//! Discord Rich Presence: "Listening to <song> · <artist>" on the listener's
//! Discord profile, while Beatra plays (Settings → Show on Discord, on by
//! default).
//!
//! It talks only to the Discord app on this computer, through its local IPC
//! socket (named pipe on Windows); nothing goes over the network from here.
//! All of it runs on one thread of its own: a Discord that is closed, slow or
//! gone never holds up the interface or the player. What the player reports
//! (controls::controls_update) is handed over through a channel; the thread
//! shows Discord at most one change every 5 s, takes the status away as soon as
//! the music stops (and on quit), and connects again by itself when Discord
//! starts later.

use std::collections::VecDeque;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use discord_rich_presence::activity::{Activity, ActivityType, Assets, Button, StatusDisplayType, Timestamps};
use discord_rich_presence::{DiscordIpc, DiscordIpcClient};
use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::AppState;

/// The Beatra Discord application's id: the Beatra bot's (it is public, not a
/// secret: the bot's invite link and every Rich Presence carry it). Shown in
/// Discord as "Listening to Beatra". An empty id would turn the feature off
/// (no thread, no connection, and Settings would not offer it).
pub const DISCORD_APP_ID: &str = "774043716797071371";

/// The image shown when a song has no usable cover, and as the small badge:
/// Beatra's logo, by URL (Discord shows https images), so nothing has to be
/// uploaded to the application's Rich Presence assets. Discord keeps its own
/// copy of an outside image for a long time, per address, so a new logo gets a
/// new `v`: the old picture stays in Discord's cache under the old address.
const LOGO: &str = "https://beatra.app/logo.png?v=2";

/// At most one change shown on Discord per this long.
const MIN_INTERVAL: Duration = Duration::from_secs(5);
/// Discord takes five updates in twenty seconds. The last of them is kept for
/// taking the status away, which never waits behind songs skipped quickly.
const WINDOW: Duration = Duration::from_secs(20);
const PER_WINDOW: usize = 5;
/// The music stopped: the status goes away, nothing is shown while paused. Only
/// this moment is waited, so a stop between two songs does not make it blink.
const HIDE_AFTER: Duration = Duration::from_secs(1);
/// While Discord is not reachable, how often to look for it again.
const RETRY: Duration = Duration::from_secs(20);
/// A seek (or a drifting clock) moves the shown start by more than this: resend.
const DRIFT_MS: i64 = 3000;
const SITE: &str = "https://beatra.app";
/// Where "Get Beatra" goes: the desktop download page.
const DOWNLOAD: &str = "https://beatra.app/desktop";

/// Whether an application id is set in this build.
pub fn available() -> bool {
    valid_app_id(DISCORD_APP_ID)
}

/// Discord ids are snowflakes: 17 to 20 digits.
fn valid_app_id(id: &str) -> bool {
    (17..=20).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}

/// What the player says is playing (a copy of what the OS media controls get).
#[derive(Debug, Clone, PartialEq)]
pub struct Song {
    pub key: String,
    pub title: String,
    pub artist: Option<String>,
    pub artwork: Option<String>,
    pub duration: f64,
    pub position: f64,
    pub playing: bool,
    /// The song's Beatra catalogue id, when it has one: the links are made of it.
    pub track_id: Option<String>,
    /// Whether beatra.app has a page for the song, and for its artist. Without
    /// one the title and the artist are plain text: no link to somewhere else.
    pub song_page: bool,
    pub artist_page: bool,
    /// The buttons' labels in the listener's language: "Play this song on Beatra", "Listen with Beatra too".
    pub listen_label: Option<String>,
    pub get_label: Option<String>,
    /// One of the listener's own files (local.rs): shown without Beatra's
    /// links and buttons (it is not a song anyone else can open).
    pub local: bool,
}

/// Marks the links on a Discord profile, so the website can tell how many
/// visits come from there (a fixed tag: nothing about the listener).
const REF: &str = "?ref=discord-rpc";

/// Where the song's title, cover and "Listen" button go: beatra.app/go/song/<id>
/// opens the song's page. Only for a song that has one (Song::song_page); should
/// it be gone by the time somebody clicks, the website opens the download page.
fn song_link(track_id: Option<&str>) -> Option<String> {
    catalogue_id(track_id).map(|id| format!("{SITE}/go/song/{id}{REF}"))
}

/// Where the artist's name goes: beatra.app/go/artist/<song id> opens the
/// song's artist's page, for an artist that has one (Song::artist_page). Keyed
/// by the song: the app knows the song's catalogue id, not the artist's.
fn artist_link(track_id: Option<&str>) -> Option<String> {
    catalogue_id(track_id).map(|id| format!("{SITE}/go/artist/{id}{REF}"))
}

/// A Beatra catalogue id (20 to 24 hex digits), safe to put in a link.
fn catalogue_id(track_id: Option<&str>) -> Option<&str> {
    track_id.filter(|id| matches!(id.len(), 20..=24) && id.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// A button label: Discord allows 32 characters.
fn label(text: Option<&str>, fallback: &str) -> String {
    let text = field(text.unwrap_or(""), fallback);
    text.chars().take(32).collect::<String>().trim().to_string()
}

enum Msg {
    Enabled(bool),
    Now(Option<Song>),
    Quit(Sender<()>),
}

struct Shared {
    tx: Sender<Msg>,
    connected: Arc<Mutex<bool>>,
}

static WORKER: OnceLock<Shared> = OnceLock::new();
/// The player's latest report and when it came, kept while the option is off
/// too: turned on in the middle of a song, Discord shows it at once.
static LAST: Mutex<Option<(Song, Instant)>> = Mutex::new(None);

fn last_song() -> Option<Song> {
    let (mut song, at) = LAST.lock().ok()?.clone()?;
    if song.playing {
        song.position += at.elapsed().as_secs_f64();
    }
    Some(song)
}

fn worker() -> Option<&'static Shared> {
    if !available() {
        return None;
    }
    Some(WORKER.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        let connected = Arc::new(Mutex::new(false));
        let flag = connected.clone();
        let spawned = std::thread::Builder::new().name("discord-presence".into()).spawn(move || run(rx, flag));
        if let Err(e) = spawned {
            log::warn!("discord: could not start: {e}");
        }
        Shared { tx, connected }
    }))
}

/// Called once at start-up with the saved setting.
pub fn init(app: &AppHandle) {
    let on = app.state::<AppState>().settings.get().discord_presence;
    if on {
        set_enabled(true);
    }
}

/// The setting changed.
pub fn set_enabled(on: bool) {
    // Turned off before it ever started: nothing to stop.
    if !on && WORKER.get().is_none() {
        return;
    }
    if let Some(w) = worker() {
        let _ = w.tx.send(Msg::Enabled(on));
        if on {
            let _ = w.tx.send(Msg::Now(last_song()));
        }
    }
}

/// The player's report; cheap, called often.
pub fn now_playing(song: Option<Song>) {
    if let Ok(mut last) = LAST.lock() {
        *last = song.clone().map(|s| (s, Instant::now()));
    }
    if let Some(w) = WORKER.get() {
        let _ = w.tx.send(Msg::Now(song));
    }
}

/// On quit: clears the status, waiting a moment at most.
pub fn shutdown() {
    if let Some(w) = WORKER.get() {
        let (done_tx, done_rx) = mpsc::channel();
        if w.tx.send(Msg::Quit(done_tx)).is_ok() {
            let _ = done_rx.recv_timeout(Duration::from_millis(500));
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordStatus {
    /// This build has an application id (else Settings hides the option).
    available: bool,
    /// Discord is open and has the connection.
    connected: bool,
}

#[tauri::command(async)]
pub fn discord_status() -> DiscordStatus {
    let connected = WORKER.get().and_then(|w| w.connected.lock().ok().map(|c| *c)).unwrap_or(false);
    DiscordStatus { available: available(), connected }
}

// ── What Discord is shown ────────────────────────────────────────────────────

/// What to show: computed from the song; compared to what was sent to decide
/// whether Discord needs to hear about it.
#[derive(Debug, Clone, PartialEq)]
struct Shown {
    key: String,
    details: String,
    state: String,
    image: String,
    /// The song's link (see `song_link`), when it has a page.
    link: Option<String>,
    /// The artist's link (see `artist_link`), when the song has an id and an artist.
    artist_link: Option<String>,
    listen_label: String,
    get_label: String,
    /// Unix milliseconds when the song (as it plays now) started, and ends.
    start_ms: i64,
    end_ms: Option<i64>,
    /// The listener's own file: no links, no buttons.
    local: bool,
}

impl Shown {
    fn from_song(song: &Song, now_ms: i64) -> Self {
        let position_ms = (song.position.max(0.0) * 1000.0).min(1e12) as i64;
        let start_ms = now_ms - position_ms;
        let end_ms = (song.duration > 0.0 && song.duration < 1e9).then(|| start_ms + (song.duration * 1000.0) as i64);
        Self {
            key: song.key.clone(),
            details: field(&song.title, "Beatra"),
            state: field(song.artist.as_deref().unwrap_or(""), "Beatra"),
            image: song.artwork.as_deref().and_then(crate::images::cover_source).filter(|u| u.len() <= 256).unwrap_or_else(|| LOGO.into()),
            link: song_link(song.track_id.as_deref()).filter(|_| song.song_page && !song.local),
            artist_link: song.artist.as_deref().filter(|a| a.trim().chars().count() >= 2 && song.artist_page && !song.local).and(artist_link(song.track_id.as_deref())),
            listen_label: label(song.listen_label.as_deref(), "Play this song on Beatra"),
            get_label: label(song.get_label.as_deref(), "Listen with Beatra too"),
            start_ms,
            end_ms,
            local: song.local,
        }
    }

    /// Worth telling Discord: another song, or a jump in time.
    fn differs(&self, sent: &Shown) -> bool {
        self.key != sent.key
            || self.details != sent.details
            || self.state != sent.state
            || self.image != sent.image
            || self.link != sent.link
            || self.artist_link != sent.artist_link
            || self.listen_label != sent.listen_label
            || self.get_label != sent.get_label
            || self.local != sent.local
            || (self.start_ms - sent.start_ms).abs() > DRIFT_MS
    }

    fn activity(&self) -> Activity<'_> {
        // The cover and the title open the song's page and the artist's name
        // the artist's, where there is one; else they are only shown. The way
        // to Beatra itself is the button, and nothing else.
        let mut assets = Assets::new().large_image(self.image.as_str()).large_text(self.details.as_str());
        if let Some(link) = &self.link {
            assets = assets.large_url(link.as_str());
        }
        if self.image != LOGO {
            assets = assets.small_image(LOGO).small_text("Beatra");
        }
        let mut buttons = Vec::with_capacity(2);
        if let Some(link) = &self.link {
            buttons.push(Button::new(self.listen_label.as_str(), link.as_str()));
        }
        buttons.push(Button::new(self.get_label.as_str(), DOWNLOAD));
        let mut activity = Activity::new()
            .activity_type(ActivityType::Listening)
            .status_display_type(StatusDisplayType::Details)
            .details(self.details.as_str())
            .state(self.state.as_str())
            .assets(assets);
        // The listener's own file: the song alone, no links or buttons.
        if self.local {
            return self.with_clock(activity);
        }
        activity = activity.buttons(buttons);
        if let Some(link) = &self.link {
            activity = activity.details_url(link.as_str());
        }
        if let Some(link) = &self.artist_link {
            activity = activity.state_url(link.as_str());
        }
        self.with_clock(activity)
    }

    fn with_clock<'a>(&self, activity: Activity<'a>) -> Activity<'a> {
        let mut ts = Timestamps::new().start(self.start_ms);
        if let Some(end) = self.end_ms {
            ts = ts.end(end);
        }
        activity.timestamps(ts)
    }
}

/// Discord takes 2 to 128 characters per line.
fn field(text: &str, fallback: &str) -> String {
    let clean: String = text.chars().filter(|c| !c.is_control()).collect();
    let clean = clean.trim();
    let clean = if clean.chars().count() < 2 { fallback } else { clean };
    if clean.chars().count() <= 128 {
        return clean.to_string();
    }
    let mut cut: String = clean.chars().take(127).collect();
    cut.push('…');
    cut
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

// ── The thread ───────────────────────────────────────────────────────────────

struct Conn {
    client: Option<DiscordIpcClient>,
    next_try: Instant,
    connected: Arc<Mutex<bool>>,
}

impl Conn {
    fn set_connected(&self, on: bool) {
        if let Ok(mut c) = self.connected.lock() {
            *c = on;
        }
    }

    /// A connection, opening one if it is time to try; None while Discord is not there.
    fn get(&mut self) -> Option<&mut DiscordIpcClient> {
        if self.client.is_none() {
            if Instant::now() < self.next_try {
                return None;
            }
            self.next_try = Instant::now() + RETRY;
            let mut client = DiscordIpcClient::new(DISCORD_APP_ID);
            // Discord not running is the usual case: not logged.
            if client.connect().is_err() {
                return None;
            }
            log::info!("discord: connected");
            self.set_connected(true);
            self.client = Some(client);
        }
        self.client.as_mut()
    }

    fn drop_conn(&mut self, why: &str) {
        if let Some(mut client) = self.client.take() {
            let _ = client.close();
            log::info!("discord: disconnected ({why})");
        }
        self.set_connected(false);
        self.next_try = Instant::now() + RETRY;
    }

    /// Just turned on: looked for at once, not after the wait the turning off began.
    fn try_now(&mut self) {
        self.next_try = Instant::now();
    }

    /// Sends and reads Discord's answer (so its replies never pile up unread).
    /// A failure drops the connection; it is opened again later.
    fn send(&mut self, shown: Option<&Shown>) -> bool {
        let Some(client) = self.get() else { return false };
        let sent = match shown {
            Some(s) => client.set_activity(s.activity()),
            None => client.clear_activity(),
        };
        let ok = sent.is_ok() && client.recv().is_ok();
        if !ok {
            self.drop_conn("Discord closed");
        }
        ok
    }
}

/// What was sent to Discord lately: when the next change may go.
#[derive(Default)]
struct Sends {
    last: VecDeque<Instant>,
    shown: Option<Instant>,
}

impl Sends {
    fn allowed(&mut self, show: bool, now: Instant) -> bool {
        while self.last.front().is_some_and(|t| now.duration_since(*t) >= WINDOW) {
            self.last.pop_front();
        }
        if show {
            self.last.len() < PER_WINDOW - 1 && self.shown.is_none_or(|t| now.duration_since(t) >= MIN_INTERVAL)
        } else {
            self.last.len() < PER_WINDOW
        }
    }

    fn sent(&mut self, show: bool, now: Instant) {
        self.last.push_back(now);
        if show {
            self.shown = Some(now);
        }
    }
}

fn run(rx: Receiver<Msg>, connected: Arc<Mutex<bool>>) {
    let mut conn = Conn { client: None, next_try: Instant::now(), connected };
    let mut enabled = false;
    let mut song: Option<Song> = None;
    // When the latest report arrived: its position is as of then.
    let mut song_at = Instant::now();
    // When the music stopped, if it played before.
    let mut stopped_at: Option<Instant> = None;
    // What Discord shows (None: nothing), and when it was told what.
    let mut sent: Option<Shown> = None;
    let mut sends = Sends::default();

    loop {
        // Turned off, nothing happens by itself: the thread sleeps until told
        // something (no wake-up every second for nothing).
        let wait = match stopped_at {
            _ if !enabled => Duration::from_secs(3600),
            // Just stopped: awake when it is time to take the status away.
            Some(at) if sent.is_some() => HIDE_AFTER.saturating_sub(at.elapsed()).clamp(Duration::from_millis(20), HIDE_AFTER),
            _ => Duration::from_secs(1),
        };
        match rx.recv_timeout(wait) {
            Ok(Msg::Enabled(on)) => {
                if on && !enabled {
                    conn.try_now();
                }
                enabled = on;
                if !on {
                    if sent.is_some() {
                        let _ = conn.send(None);
                    }
                    sent = None;
                    conn.drop_conn("turned off");
                }
            }
            Ok(Msg::Now(next)) => {
                let was_playing = song.as_ref().is_some_and(|s| s.playing);
                match &next {
                    Some(s) if !s.playing => {
                        if was_playing {
                            stopped_at = Some(Instant::now());
                        }
                    }
                    _ => stopped_at = None,
                }
                song = next;
                song_at = Instant::now();
            }
            Ok(Msg::Quit(done)) => {
                if sent.is_some() {
                    let _ = conn.send(None);
                }
                conn.drop_conn("quit");
                let _ = done.send(());
                return;
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        if !enabled {
            continue;
        }

        // What should be shown now: the song while it plays, else nothing.
        let want = match &song {
            Some(s) if s.playing => {
                // The position as of now, not as of the report.
                let mut s = s.clone();
                s.position += song_at.elapsed().as_secs_f64();
                Some(Shown::from_song(&s, now_ms()))
            }
            Some(_) if stopped_at.is_some_and(|t| t.elapsed() < HIDE_AFTER) => sent.clone(),
            _ => None,
        };
        let needed = match (&want, &sent) {
            (None, None) => false,
            (Some(w), Some(s)) => w.differs(s),
            _ => true,
        };
        // A lost connection: show the current state again once Discord is back.
        let reconnect = want.is_some() && conn.client.is_none();
        if !needed && !reconnect {
            continue;
        }
        if !sends.allowed(want.is_some(), Instant::now()) {
            continue;
        }
        if conn.client.is_none() && Instant::now() < conn.next_try {
            continue;
        }
        if conn.send(want.as_ref()) {
            sends.sent(want.is_some(), Instant::now());
            sent = want;
        } else {
            sent = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn song(playing: bool, position: f64) -> Song {
        Song {
            key: "abcdefghijk".into(),
            title: "Song".into(),
            artist: Some("Artist".into()),
            artwork: Some("https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg".into()),
            duration: 200.0,
            position,
            playing,
            track_id: Some("d558f590f0fb6b4ac349acd7".into()),
            song_page: true,
            artist_page: true,
            listen_label: Some("Dinle".into()),
            get_label: None,
            local: false,
        }
    }

    #[test]
    fn a_local_file_has_no_links() {
        let mut own = song(true, 10.0);
        (own.local, own.track_id, own.artwork) = (true, None, Some("localcover://localhost/0123456789abcdef0123456789abcdef".into()));
        let s = Shown::from_song(&own, 1_000_000);
        assert_eq!(s.image, LOGO);
        let activity = serde_json::to_value(s.activity()).unwrap();
        assert_eq!(activity["details"], "Song");
        assert!(activity.get("buttons").is_none_or(|b| b.is_null()), "{activity}");
        assert!(activity.get("details_url").is_none_or(|b| b.is_null()), "{activity}");
        assert!(activity["assets"].get("large_url").is_none_or(|b| b.is_null()), "{activity}");
        assert!(activity.get("timestamps").is_some());
    }

    #[test]
    fn app_id_shape() {
        assert!(!valid_app_id(""));
        assert!(!valid_app_id("12345"));
        assert!(!valid_app_id("12345678901234567x"));
        assert!(valid_app_id("123456789012345678"));
    }

    #[test]
    fn fields_fit_discord() {
        assert_eq!(field("a", "Beatra"), "Beatra");
        assert_eq!(field("  Hi\u{7}  ", "Beatra"), "Hi");
        let long = "x".repeat(300);
        assert_eq!(field(&long, "Beatra").chars().count(), 128);
    }

    #[test]
    fn cover_only_from_allowed_hosts() {
        let s = Shown::from_song(&song(true, 0.0), 1_000_000);
        assert!(s.image.starts_with("https://i.ytimg.com/"));
        let mut other = song(true, 0.0);
        other.artwork = Some("https://evil.example/x.jpg".into());
        assert_eq!(Shown::from_song(&other, 0).image, LOGO);
        other.artwork = Some("http://i.ytimg.com/x.jpg".into());
        assert_eq!(Shown::from_song(&other, 0).image, LOGO);
    }

    #[test]
    fn song_and_artist_links() {
        let s = Shown::from_song(&song(true, 0.0), 0);
        assert_eq!(s.link.as_deref(), Some("https://beatra.app/go/song/d558f590f0fb6b4ac349acd7?ref=discord-rpc"));
        assert_eq!(s.artist_link.as_deref(), Some("https://beatra.app/go/artist/d558f590f0fb6b4ac349acd7?ref=discord-rpc"));
        // Only the artist has a page: the title is plain text, and the other way round.
        let mut half = song(true, 0.0);
        half.song_page = false;
        let s = Shown::from_song(&half, 0);
        assert!(s.link.is_none() && s.artist_link.is_some());
        (half.song_page, half.artist_page) = (true, false);
        let s = Shown::from_song(&half, 0);
        assert!(s.link.is_some() && s.artist_link.is_none());
        // Not in the catalogue: no link at all.
        let mut other = song(true, 0.0);
        other.track_id = None;
        let s = Shown::from_song(&other, 0);
        assert_eq!((s.link, s.artist_link), (None, None));
        // An id that isn't one: no links built from it.
        other.track_id = Some("../../evil?x=1".into());
        assert_eq!(Shown::from_song(&other, 0).artist_link, None);
        // No artist name to click: no artist link.
        let mut nameless = song(true, 0.0);
        nameless.artist = None;
        assert_eq!(Shown::from_song(&nameless, 0).artist_link, None);
    }

    /// A song without pages is text and a picture; the one way to Beatra is the button.
    #[test]
    fn without_pages_nothing_but_the_button_is_a_link() {
        let mut other = song(true, 0.0);
        (other.song_page, other.artist_page) = (false, false);
        let shown = Shown::from_song(&other, 0);
        let sent = serde_json::to_value(shown.activity()).unwrap();
        for at in ["/details_url", "/state_url", "/assets/large_url", "/assets/small_url"] {
            assert!(sent.pointer(at).is_none_or(|v| v.is_null()), "{at}: {sent}");
        }
        let buttons = sent["buttons"].as_array().unwrap();
        assert_eq!(buttons.len(), 1);
        assert_eq!(buttons[0]["url"], DOWNLOAD);
        // The answer that it has pages is worth telling Discord.
        assert!(Shown::from_song(&song(true, 0.0), 0).differs(&shown));
    }

    #[test]
    fn timestamps_and_changes() {
        let a = Shown::from_song(&song(true, 10.0), 100_000);
        assert_eq!(a.start_ms, 90_000);
        assert_eq!(a.end_ms, Some(290_000));
        // The same song a moment later: nothing to send.
        let b = Shown::from_song(&song(true, 15.0), 105_200);
        assert!(!b.differs(&a));
        // A seek: sent.
        let c = Shown::from_song(&song(true, 60.0), 105_200);
        assert!(c.differs(&a));
        assert_eq!(a.state, "Artist");
        // No artist (one's own music).
        let mut bare = song(true, 15.0);
        bare.artist = None;
        assert_eq!(Shown::from_song(&bare, 105_000).state, "Beatra");
    }

    #[test]
    fn taking_the_status_away_never_waits() {
        let start = Instant::now();
        let at = |s: u64| start + Duration::from_secs(s);
        let mut sends = Sends::default();
        // Play and pause over and over: songs wait their turn, the clearing does not.
        let mut told = Vec::new();
        for s in 0..60 {
            let show = s % 2 == 0;
            if show && sends.allowed(true, at(s)) {
                sends.sent(true, at(s));
                told.push(s);
                assert!(sends.allowed(false, at(s + 1)), "second {s}");
                sends.sent(false, at(s + 1));
                told.push(s + 1);
            }
        }
        for t in &told {
            assert!(told.iter().filter(|o| (*t..*t + 20).contains(*o)).count() <= PER_WINDOW, "{told:?}");
        }
        // One song after another: every five seconds.
        let mut sends = Sends::default();
        for s in (0..60).step_by(5) {
            assert!(sends.allowed(true, at(s)), "second {s}");
            sends.sent(true, at(s));
            assert!(!sends.allowed(true, at(s + 4)));
        }
    }

    /// The tests with a stand-in for Discord's socket, one at a time: where it is looked for is the process's.
    #[cfg(unix)]
    static SOCKET: Mutex<()> = Mutex::new(());

    /// The whole exchange with a stand-in for Discord's local socket: the
    /// handshake, a "Listening" activity, clearing it, and a Discord that went away.
    #[cfg(unix)]
    #[test]
    fn talks_to_a_discord_socket() {
        use std::io::{Read, Write};
        use std::os::unix::net::UnixListener;

        let _one = SOCKET.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("beatra-discord-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let listener = UnixListener::bind(dir.join("discord-ipc-0")).unwrap();
        // Looked at first by the client (macOS has no XDG_RUNTIME_DIR of its own).
        std::env::set_var("XDG_RUNTIME_DIR", &dir);

        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut frames = Vec::new();
            let read = |sock: &mut std::os::unix::net::UnixStream| -> Option<(u32, serde_json::Value)> {
                let mut head = [0u8; 8];
                sock.read_exact(&mut head).ok()?;
                let op = u32::from_le_bytes(head[..4].try_into().unwrap());
                let len = u32::from_le_bytes(head[4..].try_into().unwrap()) as usize;
                let mut body = vec![0u8; len];
                sock.read_exact(&mut body).ok()?;
                Some((op, serde_json::from_slice(&body).unwrap()))
            };
            let reply = |sock: &mut std::os::unix::net::UnixStream, body: &str| {
                let mut out = 1u32.to_le_bytes().to_vec();
                out.extend((body.len() as u32).to_le_bytes());
                out.extend(body.as_bytes());
                sock.write_all(&out).unwrap();
            };
            // Handshake, then two commands, each answered.
            for _ in 0..3 {
                let Some(frame) = read(&mut sock) else { break };
                reply(&mut sock, r#"{"cmd":"DISPATCH","evt":"READY","data":{}}"#);
                frames.push(frame);
            }
            frames
        });

        let connected = Arc::new(Mutex::new(false));
        let mut conn = Conn { client: None, next_try: Instant::now(), connected: connected.clone() };
        let shown = Shown::from_song(&song(true, 10.0), 100_000);
        assert!(conn.send(Some(&shown)));
        assert!(*connected.lock().unwrap());
        assert!(conn.send(None));
        // Turned off and on again: looked for at once, not 20 s later.
        conn.drop_conn("turned off");
        assert!(conn.next_try > Instant::now());
        conn.try_now();
        assert!(conn.next_try <= Instant::now());
        let frames = server.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(frames.len(), 3);
        assert_eq!(frames[0].0, 0, "handshake");
        assert_eq!(frames[0].1["v"], 1);
        let activity = &frames[1].1["args"]["activity"];
        assert_eq!(frames[1].1["cmd"], "SET_ACTIVITY");
        assert_eq!(activity["type"], 2, "Listening");
        assert_eq!(activity["status_display_type"], 2);
        assert_eq!(activity["details"], "Song");
        assert_eq!(activity["state"], "Artist");
        assert_eq!(activity["timestamps"]["start"], 90_000);
        assert_eq!(activity["timestamps"]["end"], 290_000);
        assert_eq!(activity["assets"]["large_image"], "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg");
        assert_eq!(activity["assets"]["small_image"], LOGO);
        assert_eq!(activity["details_url"], "https://beatra.app/go/song/d558f590f0fb6b4ac349acd7?ref=discord-rpc");
        assert_eq!(activity["state_url"], "https://beatra.app/go/artist/d558f590f0fb6b4ac349acd7?ref=discord-rpc");
        assert_eq!(activity["assets"]["large_url"], "https://beatra.app/go/song/d558f590f0fb6b4ac349acd7?ref=discord-rpc");
        assert_eq!(activity["buttons"][0]["label"], "Dinle");
        assert_eq!(activity["buttons"][0]["url"], "https://beatra.app/go/song/d558f590f0fb6b4ac349acd7?ref=discord-rpc");
        assert_eq!(activity["buttons"][1]["label"], "Listen with Beatra too");
        assert_eq!(activity["buttons"][1]["url"], "https://beatra.app/desktop");
        assert!(frames[2].1["args"]["activity"].is_null(), "cleared");

        // Discord went away: the send fails quietly and the connection is dropped.
        assert!(!conn.send(None));
        assert!(!*connected.lock().unwrap());
        assert!(conn.client.is_none());
    }

    /// The whole thread: shown while playing, gone about a second after a
    /// pause (no "paused" of any kind), back with the music, and steady over a
    /// stop shorter than that, between two songs.
    #[cfg(unix)]
    #[test]
    fn nothing_is_shown_while_paused() {
        use std::io::{Read, Write};
        use std::os::unix::net::UnixListener;

        let _one = SOCKET.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("beatra-discord-run-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let listener = UnixListener::bind(dir.join("discord-ipc-0")).unwrap();
        std::env::set_var("XDG_RUNTIME_DIR", &dir);
        let (seen_tx, seen) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            loop {
                let mut head = [0u8; 8];
                if sock.read_exact(&mut head).is_err() {
                    return;
                }
                let mut body = vec![0u8; u32::from_le_bytes(head[4..].try_into().unwrap()) as usize];
                if sock.read_exact(&mut body).is_err() {
                    return;
                }
                let answer = br#"{"cmd":"DISPATCH","evt":"READY","data":{}}"#;
                let mut out = 1u32.to_le_bytes().to_vec();
                out.extend((answer.len() as u32).to_le_bytes());
                out.extend(answer);
                let _ = sock.write_all(&out);
                let frame: serde_json::Value = serde_json::from_slice(&body).unwrap();
                if frame["cmd"] == "SET_ACTIVITY" {
                    let _ = seen_tx.send(frame["args"]["activity"].clone());
                }
            }
        });

        let (tx, rx) = mpsc::channel();
        let worker = std::thread::spawn(move || run(rx, Arc::new(Mutex::new(false))));
        let now = |s: Song| tx.send(Msg::Now(Some(s))).unwrap();
        let next = |secs: f64| seen.recv_timeout(Duration::from_secs_f64(secs));
        tx.send(Msg::Enabled(true)).unwrap();
        // The last session's song, paused: nothing.
        now(song(false, 10.0));
        assert!(next(1.3).is_err());
        now(song(true, 10.0));
        assert_eq!(next(2.0).unwrap()["details"], "Song");
        // A stop shorter than the moment waited: nothing changes.
        now(song(false, 11.0));
        std::thread::sleep(Duration::from_millis(300));
        now(song(true, 11.0));
        assert!(next(1.3).is_err());
        // Paused: gone, and nothing else is ever sent.
        let paused = Instant::now();
        now(song(false, 13.0));
        assert!(next(2.5).unwrap().is_null());
        assert!(paused.elapsed() >= Duration::from_millis(900) && paused.elapsed() < Duration::from_secs(2), "{:?}", paused.elapsed());
        assert!(next(1.3).is_err());
        // The music goes on: shown again, with its clock.
        now(song(true, 13.0));
        let back = next(6.0).unwrap();
        assert_eq!((back["state"].as_str(), back["timestamps"]["start"].is_i64()), (Some("Artist"), true));
        // Nothing in the player any more: gone at once.
        tx.send(Msg::Now(None)).unwrap();
        assert!(next(0.5).unwrap().is_null());
        let (done, quit) = mpsc::channel();
        tx.send(Msg::Quit(done)).unwrap();
        quit.recv_timeout(Duration::from_secs(1)).unwrap();
        worker.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
