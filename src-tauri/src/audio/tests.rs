//! Offline tests of the whole engine: the mixer, decks and the output
//! callback, with made-up songs and no device. A "callback" here is the real
//! one (output::fill), driven by the test instead of the system.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::deck::Deck;
use super::decode::tests::Synth;
use super::decode::{PcmSource, SourceError};
use super::dsp::fade_curve;
use super::mixer::{end_limit, CaptureResult, Cmd, EventSink, LoadInfo, Mixer, StateEvent};
use super::output::{fill, ring, CallbackState, OutShared, OutputLink};

const RATE: u32 = 48000;
/// Frames per simulated device callback.
const CB: usize = 480;

#[derive(Default)]
struct Recorder {
    states: Mutex<Vec<StateEvent>>,
    captures: Mutex<Vec<(String, f64, usize)>>,
}

impl EventSink for Recorder {
    fn state(&self, s: &StateEvent) {
        self.states.lock().unwrap().push(s.clone());
    }
    fn capture_ready(&self, id: &str, rate: f64, frames: usize) {
        self.captures.lock().unwrap().push((id.to_string(), rate, frames));
    }
}

struct Harness {
    mixer: Mixer,
    cb: CallbackState,
    shared: Arc<OutShared>,
    rec: Arc<Recorder>,
    capture: Arc<Mutex<Option<CaptureResult>>>,
    token: u64,
    /// Wait for the decks before each callback (false: real time, underruns possible).
    patient: bool,
}

fn harness() -> Harness {
    let rec = Arc::new(Recorder::default());
    let capture = Arc::new(Mutex::new(None));
    let mut mixer = Mixer::new(rec.clone(), None, capture.clone());
    let (producer, consumer) = ring(RATE);
    let shared = Arc::new(OutShared::new(RATE));
    mixer.handle(Cmd::Output(OutputLink { producer, shared: shared.clone(), rate: RATE, device: "test".into() }));
    // Full volume: what comes out is what was mixed.
    mixer.handle(Cmd::Volume(1.0));
    let cb = CallbackState::new(consumer, RATE, 1.0);
    Harness { mixer, cb, shared, rec, capture, token: 0, patient: true }
}

struct Song {
    source: Box<dyn PcmSource>,
    gain_db: f64,
    fade_sec: f64,
    start_at: f64,
    autoplay: bool,
    length: Option<f64>,
    trim_lead: bool,
}

fn song(source: impl PcmSource + 'static) -> Song {
    Song { source: Box::new(source), gain_db: 0.0, fade_sec: 0.0, start_at: 0.0, autoplay: true, length: None, trim_lead: false }
}

impl Harness {
    fn load(&mut self, s: Song) {
        self.token += 1;
        let limit = end_limit(s.source.duration(), s.length);
        let deck = Deck::start(s.source, None, RATE, s.start_at, limit, Arc::new(AtomicBool::new(false)), s.trim_lead);
        let info = LoadInfo {
            token: self.token,
            video_id: "aaaaaaaaaaa".into(),
            gain_db: s.gain_db,
            fade_sec: s.fade_sec,
            start_at: s.start_at,
            autoplay: s.autoplay,
            length: s.length,
            progress: None,
            total_bytes: 0,
            deck_rate: RATE,
        };
        self.mixer.handle(Cmd::Load(deck, info, None));
    }

    fn cmd(&mut self, c: Cmd) {
        self.mixer.handle(c);
        self.mixer.pump();
    }

    /// Plays `frames` frames through the callback; returns them (stereo).
    fn run(&mut self, frames: u32) -> Vec<f32> {
        let frames = frames as usize;
        let mut out = Vec::with_capacity(frames * 2);
        let mut buf = vec![0f32; CB * 2];
        let mut left = frames;
        while left > 0 {
            let n = CB.min(left);
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                self.mixer.pump();
                let (in_ring, done) = self.mixer.test_ring();
                if !self.patient || in_ring >= (n * 2) as u64 || done || Instant::now() > deadline {
                    break;
                }
                std::thread::sleep(Duration::from_micros(300));
            }
            fill(&mut self.cb, &self.shared, &mut buf[..n * 2], 2);
            out.extend_from_slice(&buf[..n * 2]);
            left -= n;
        }
        self.mixer.pump();
        out
    }

    fn last(&self) -> StateEvent {
        self.rec.states.lock().unwrap().last().cloned().unwrap_or_default()
    }

    fn position(&mut self) -> f64 {
        self.mixer.snapshot_event().position
    }

    fn edges(&self) -> Vec<&'static str> {
        self.rec.states.lock().unwrap().iter().flat_map(|s| s.edges.clone()).collect()
    }
}

/// The song time a clock sample says (Synth with clock: left = t / 1000).
fn clock_at(out: &[f32], frame: usize) -> f64 {
    out[frame * 2] as f64 * 1000.0
}

#[test]
fn plays_on_time_seeks_and_keeps_the_clock_monotonic() {
    let mut h = harness();
    h.load(song(Synth::new(RATE, 30.0, 0.25, true)));
    let out = h.run(RATE);
    // After the 10 ms fade-in the samples are the song's, in order, from 0 s
    // (5 ms later: the limiter's look-ahead).
    let la = 240;
    for f in [1000usize, 20000, 47000] {
        assert!((clock_at(&out, f) - (f - la) as f64 / RATE as f64).abs() < 1e-4, "frame {f}: {}", clock_at(&out, f));
    }
    // The clock says what is heard.
    let p = h.position();
    assert!((p - 1.0).abs() < 0.01, "position {p}");
    let edges = h.edges();
    assert!(edges.starts_with(&["loaded", "playing"]), "{edges:?}");

    // A seek takes effect at once: what was in the ring is skipped.
    h.cmd(Cmd::Seek(10.0));
    assert!((h.last().position - 10.0).abs() < 1e-9);
    let out = h.run(RATE / 2);
    assert!((clock_at(&out, 1000) - (10.0 + (1000 - la) as f64 / RATE as f64)).abs() < 0.002, "{}", clock_at(&out, 1000));
    let p = h.position();
    assert!((p - 10.5).abs() < 0.02, "position {p}");
    // Never backwards between seeks.
    let states = h.rec.states.lock().unwrap().clone();
    let after_seek: Vec<f64> = states.iter().map(|s| s.position).skip_while(|p| *p < 10.0).collect();
    assert!(after_seek.windows(2).all(|w| w[1] >= w[0]), "{after_seek:?}");
    // A seek past the end stops a quarter second before it (engine.ts).
    h.cmd(Cmd::Seek(100.0));
    assert!((h.last().position - 29.75).abs() < 1e-9);
}

#[test]
fn pause_holds_the_place_and_resume_carries_on() {
    let mut h = harness();
    h.load(song(Synth::new(RATE, 30.0, 0.25, true)));
    h.run(RATE / 2);
    h.cmd(Cmd::Pause);
    let quiet = h.run(RATE / 4);
    // 10 ms of fade, then silence.
    assert!(quiet[(CB * 2) * 2..].iter().all(|v| *v == 0.0));
    let held = h.position();
    h.run(RATE / 4);
    assert!((h.position() - held).abs() < 1e-9);
    assert!(h.last().paused);
    h.cmd(Cmd::Play);
    let out = h.run(RATE / 4);
    // It carries on from where the fade-out stopped, not from further on.
    let resumed = clock_at(&out, 2000);
    assert!((resumed - (held + 2000.0 / RATE as f64)).abs() < 0.02, "{resumed} vs {held}");
    let edges = h.edges();
    let i = edges.iter().position(|e| *e == "pause").expect("a pause edge");
    assert!(edges[i..].contains(&"playing"));
}

#[test]
fn a_crossfade_follows_the_equal_power_curves() {
    let mut h = harness();
    h.load(song(Synth::new(RATE, 30.0, 0.5, false)));
    h.run(RATE / 2);
    let fade = 2.0;
    h.load(Song { fade_sec: fade, ..song(Synth::new(RATE, 30.0, 0.25, false)) });
    assert!(h.mixer.snapshot_event().fading);
    // The new deck has decoded its first blocks (else the old song fades on
    // alone until it has: see render_fading_only).
    std::thread::sleep(Duration::from_millis(100));
    let out = h.run(RATE * 3);
    let left: Vec<f32> = out.iter().step_by(2).copied().collect();
    // The fade starts where the level first leaves 0.5.
    let s0 = left.iter().position(|v| (v - 0.5).abs() > 1e-4).expect("the fade starts");
    let len = (fade * RATE as f64) as usize;
    let a = fade_curve(false, 1.0, 0.0, 64);
    let b = fade_curve(true, 0.0, 1.0, 64);
    let curve = |c: &[f32], t: usize| {
        let x = 63.0 * t as f64 / len as f64;
        let k = (x.floor() as usize).min(62);
        c[k] as f64 + (c[k + 1] - c[k]) as f64 * (x - k as f64)
    };
    for t in [1usize, len / 4, len / 2, 3 * len / 4, len - 2] {
        let want = 0.5 * curve(&a, t) + 0.25 * curve(&b, t);
        // The first sample that differs may sit one frame into the curve.
        let got = left[s0 + t - 1] as f64;
        assert!((got - want).abs() < 2e-3, "t={t}: {got} vs {want}");
    }
    // After it: only the new song, and the old deck is gone.
    assert!((left[s0 + len + 1000] - 0.25).abs() < 1e-5);
    assert!(!h.mixer.snapshot_event().fading);
    // The new song's clock started at 0 and runs.
    let p = h.position();
    assert!(p > 2.0 && p < 3.1, "position {p}");
}

#[test]
fn another_song_cuts_in_at_once() {
    let mut h = harness();
    h.load(song(Synth::new(RATE, 30.0, 0.5, false)));
    h.run(RATE / 2);
    h.cmd(Cmd::Hush);
    h.load(song(Synth::new(RATE, 30.0, 0.25, false)));
    let out = h.run(RATE / 2);
    let left: Vec<f32> = out.iter().step_by(2).copied().collect();
    // Nothing of the first song after the cut (the 300 ms in the ring were skipped).
    assert!(left.iter().all(|v| *v <= 0.25 + 1e-6), "max {}", left.iter().fold(0f32, |m, v| m.max(*v)));
    assert!((left[5000] - 0.25).abs() < 1e-5);
    // A hush is not a pause the listener made.
    assert!(!h.edges().contains(&"pause"));
}

#[test]
fn ends_at_the_real_length_and_plays_again_from_the_start() {
    let mut h = harness();
    // The file claims 3 s, YouTube says 1 s: it ends at 1 s (macOS's overlong files).
    h.load(Song { length: Some(1.0), ..song(Synth::new(RATE, 3.0, 0.25, false)) });
    assert!((h.mixer.snapshot_event().duration - 1.0).abs() < 1e-9);
    let out = h.run(RATE * 2);
    let left: Vec<f32> = out.iter().step_by(2).copied().collect();
    let sounding = left.iter().filter(|v| v.abs() > 0.2).count();
    assert!((sounding as i64 - RATE as i64).abs() < 600, "{sounding} frames of sound");
    let last = h.last();
    assert!(last.ended && last.paused, "{last:?}");
    assert!(h.edges().contains(&"ended"));
    assert!((h.position() - 1.0).abs() < 0.01);
    // Play after the end: from the start.
    h.cmd(Cmd::Play);
    let out = h.run(RATE / 2);
    assert!(out.iter().step_by(2).filter(|v| v.abs() > 0.2).count() > RATE as usize / 3);
    assert!(h.position() < 0.6);

    // A file that is not overlong ends at its own end.
    let mut h = harness();
    h.load(Song { length: Some(0.9), ..song(Synth::new(RATE, 1.0, 0.25, false)) });
    let out = h.run(RATE * 2);
    let sounding = out.iter().step_by(2).filter(|v| v.abs() > 0.2).count();
    assert!((sounding as i64 - RATE as i64).abs() < 600, "{sounding}");
}

#[test]
fn songs_at_another_rate_keep_their_length() {
    let mut h = harness();
    h.load(song(Synth::new(44100, 1.0, 0.25, false)));
    let out = h.run(RATE * 2);
    let sounding = out.iter().step_by(2).filter(|v| v.abs() > 0.2).count();
    assert!((sounding as i64 - RATE as i64).abs() < 800, "{sounding}");
    assert!(h.last().ended);
}

#[test]
fn the_capture_hears_the_mix_at_eleven_khz() {
    let mut h = harness();
    h.load(song(Synth::new(RATE, 30.0, 0.25, false)));
    h.cmd(Cmd::Capture("aaaaaaaaaaa".into(), 1.0));
    h.run(RATE + RATE / 2);
    let caps = h.rec.captures.lock().unwrap().clone();
    assert_eq!(caps.len(), 1);
    assert_eq!(caps[0].0, "aaaaaaaaaaa");
    assert_eq!(caps[0].1, 12000.0);
    assert_eq!(caps[0].2, 12000);
    let got = h.capture.lock().unwrap().take().unwrap();
    assert!(got.samples.iter().all(|v| (v - 0.25).abs() < 1e-5));
}

#[test]
fn volume_and_loudness_correction_apply() {
    let mut h = harness();
    h.load(Song { gain_db: -6.0, ..song(Synth::new(RATE, 30.0, 0.5, false)) });
    let out = h.run(RATE / 2);
    assert!((out[20000] - 0.5 * 10f32.powf(-6.0 / 20.0)).abs() < 1e-4);
    // Volume is perceived: the slider squared, smoothed over ~20 ms.
    h.cmd(Cmd::Volume(0.5));
    let out = h.run(RATE / 2);
    let want = 0.5 * 10f32.powf(-6.0 / 20.0) * 0.25;
    assert!((out[out.len() - 2] - want).abs() < 1e-4, "{} vs {want}", out[out.len() - 2]);
    // A boosted, loud song is held under the limiter's ceiling.
    let mut h = harness();
    h.load(Song { gain_db: 6.0, ..song(Synth::new(RATE, 30.0, 0.9, false)) });
    let out = h.run(RATE / 2);
    assert!(out.iter().all(|v| v.abs() <= 0.8913 + 1e-4));
}

/// A song whose download stalls once: no blocks for a while after `at` blocks.
struct Stalling {
    inner: Synth,
    blocks: usize,
    at: usize,
    pause: Duration,
}

impl PcmSource for Stalling {
    fn rate(&self) -> u32 {
        self.inner.rate()
    }
    fn duration(&self) -> Option<f64> {
        self.inner.duration()
    }
    fn describe(&self) -> String {
        "stalling".into()
    }
    fn seek(&mut self, sec: f64) -> Result<(), SourceError> {
        self.inner.seek(sec)
    }
    fn next(&mut self, out: &mut Vec<f32>) -> Result<bool, SourceError> {
        self.blocks += 1;
        if self.blocks == self.at {
            std::thread::sleep(self.pause);
        }
        self.inner.next(out)
    }
}

#[test]
fn a_dry_spell_is_reported_as_waiting_then_playing() {
    let mut h = harness();
    let stall = Stalling { inner: Synth::new(RATE, 30.0, 0.25, false), blocks: 0, at: 30, pause: Duration::from_millis(900) };
    h.load(song(stall));
    h.patient = false;
    // Real time: a callback of 10 ms every 10 ms, for 2.5 s.
    let start = Instant::now();
    for i in 0..250u32 {
        h.run(CB as u32);
        let due = start + Duration::from_millis(10) * (i + 1);
        if let Some(wait) = due.checked_duration_since(Instant::now()) {
            std::thread::sleep(wait);
        }
    }
    let edges = h.edges();
    let w = edges.iter().position(|e| *e == "waiting").unwrap_or_else(|| panic!("no waiting edge: {edges:?}"));
    assert!(edges[w..].contains(&"playing"), "{edges:?}");
    assert!(!h.last().waiting);
    // The clock stood still while it waited, and plays on after.
    assert!(h.position() > 0.5);
}

#[test]
fn a_decode_error_is_reported_once() {
    struct Broken(Synth, usize);
    impl PcmSource for Broken {
        fn rate(&self) -> u32 {
            self.0.rate()
        }
        fn duration(&self) -> Option<f64> {
            self.0.duration()
        }
        fn describe(&self) -> String {
            "broken".into()
        }
        fn seek(&mut self, sec: f64) -> Result<(), SourceError> {
            self.0.seek(sec)
        }
        fn next(&mut self, out: &mut Vec<f32>) -> Result<bool, SourceError> {
            self.1 += 1;
            if self.1 > 20 {
                return Err(SourceError::Io("download failed".into()));
            }
            self.0.next(out)
        }
    }
    let mut h = harness();
    h.load(song(Broken(Synth::new(RATE, 30.0, 0.25, false), 0)));
    h.run(RATE);
    let edges = h.edges();
    assert_eq!(edges.iter().filter(|e| **e == "error").count(), 1, "{edges:?}");
    assert!(h.last().error.unwrap_or_default().starts_with("io"));
    // Stop clears it.
    h.cmd(Cmd::Stop(0));
    let last = h.last();
    assert!(!last.has_source && last.error.is_none());
}

#[test]
fn a_new_output_keeps_the_place() {
    let mut h = harness();
    h.load(song(Synth::new(RATE, 30.0, 0.25, true)));
    h.run(RATE);
    let before = h.position();
    // The device changed (to 44.1 kHz): a new ring, the song re-sought to what was heard.
    let (producer, consumer) = ring(44100);
    let shared = Arc::new(OutShared::new(44100));
    h.mixer.handle(Cmd::Output(OutputLink { producer, shared: shared.clone(), rate: 44100, device: "other".into() }));
    h.shared = shared;
    h.cb = CallbackState::new(consumer, 44100, 1.0);
    assert!((h.position() - before).abs() < 0.02, "{} vs {before}", h.position());
    let mut buf = vec![0f32; 2000];
    for _ in 0..200 {
        h.mixer.pump();
        std::thread::sleep(Duration::from_millis(1));
    }
    fill(&mut h.cb, &h.shared, &mut buf, 2);
    // The song carries on at the new rate from the same spot.
    let heard = buf[1600] as f64 * 1000.0;
    assert!((heard - before).abs() < 0.05, "{heard} vs {before}");
    assert!(h.shared.playing.load(Ordering::Acquire));
}

// ── smart transitions (smart.rs) ─────────────────────────────────────────────

/// A song made of parts of a constant level: (seconds, level).
struct Shaped {
    parts: Vec<(u64, f32)>,
    frames: u64,
    pos: u64,
}

impl Shaped {
    fn new(parts: &[(f64, f32)]) -> Self {
        let mut at = 0u64;
        let parts: Vec<(u64, f32)> = parts
            .iter()
            .map(|(sec, level)| {
                at += (sec * RATE as f64) as u64;
                (at, *level)
            })
            .collect();
        Self { parts, frames: at, pos: 0 }
    }

    fn level(&self, frame: u64) -> f32 {
        self.parts.iter().find(|(end, _)| frame < *end).map(|(_, l)| *l).unwrap_or(0.0)
    }
}

impl PcmSource for Shaped {
    fn rate(&self) -> u32 {
        RATE
    }
    fn duration(&self) -> Option<f64> {
        Some(self.frames as f64 / RATE as f64)
    }
    fn describe(&self) -> String {
        "shaped".into()
    }
    fn seek(&mut self, sec: f64) -> Result<(), SourceError> {
        self.pos = ((sec * RATE as f64).round() as u64).min(self.frames);
        Ok(())
    }
    fn next(&mut self, out: &mut Vec<f32>) -> Result<bool, SourceError> {
        out.clear();
        let n = 1024u64.min(self.frames - self.pos);
        if n == 0 {
            return Ok(false);
        }
        for i in 0..n {
            let l = self.level(self.pos + i);
            out.push(l);
            out.push(l);
        }
        self.pos += n;
        Ok(true)
    }
}

/// The effective end, once the deck has decoded to the end (the test runs
/// faster than real time: the deck is given the time it would have had).
fn effective_end(h: &mut Harness) -> Option<f64> {
    let until = Instant::now() + Duration::from_secs(3);
    loop {
        let end = h.mixer.snapshot_event().effective_end;
        if end.is_some() || Instant::now() > until {
            return end;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn sounding(out: &[f32], above: f32) -> usize {
    out.iter().step_by(2).filter(|v| v.abs() > above).count()
}

#[test]
fn a_silent_end_is_cut_and_known_ahead() {
    let mut h = harness();
    // 62 s of music, then 8 s of silence.
    h.load(Song { start_at: 50.0, ..song(Shaped::new(&[(62.0, 0.25), (8.0, 0.0)])) });
    h.run(RATE);
    // Known 11 s before the end of the music (the deck decoded the rest).
    let end = effective_end(&mut h).expect("an effective end");
    assert!((end - 62.15).abs() < 0.01, "{end}");
    assert!(h.position() < 51.1);
    let out = h.run(RATE * 15);
    // The song ended where the sound did, not 8 s later.
    assert!(h.last().ended && h.edges().contains(&"ended"));
    assert!((h.position() - 62.15).abs() < 0.02, "{}", h.position());
    let heard = sounding(&out, 0.2);
    assert!((heard as i64 - (11 * RATE) as i64).abs() < 600, "{heard}");
    // After the end: nothing more of it (no 8 s of silence played out).
    let total = out.len() / 2;
    let last_sound = out.iter().step_by(2).rposition(|v| v.abs() > 0.2).unwrap();
    assert!(total - last_sound > 3 * RATE as usize);
}

#[test]
fn a_seek_back_measures_the_end_again() {
    let mut h = harness();
    h.load(Song { start_at: 50.0, ..song(Shaped::new(&[(62.0, 0.25), (8.0, 0.0)])) });
    h.run(RATE);
    assert!(effective_end(&mut h).is_some());
    // Back to the middle: far from the end, nothing is known yet.
    h.cmd(Cmd::Seek(10.0));
    h.run(RATE / 2);
    assert_eq!(effective_end(&mut h), None);
    // A seek into the silence itself plays it out.
    h.cmd(Cmd::Seek(65.0));
    h.run(RATE);
    assert_eq!(effective_end(&mut h), None);
}

#[test]
fn quiet_music_and_short_songs_are_not_cut() {
    // A quiet outro (-40 dBFS) is music: the song plays to its end.
    let mut h = harness();
    h.load(Song { start_at: 50.0, ..song(Shaped::new(&[(60.0, 0.25), (10.0, 0.01)])) });
    let out = h.run(RATE * 22);
    assert!(h.rec.states.lock().unwrap().iter().all(|s| s.effective_end.is_none()));
    assert!(h.last().ended);
    assert!((h.position() - 70.0).abs() < 0.02, "{}", h.position());
    let quiet = sounding(&out, 0.005);
    assert!((quiet as i64 - (20 * RATE) as i64).abs() < 600, "{quiet}");

    // Under a minute: left as it is, silence and all.
    let mut h = harness();
    h.load(Song { trim_lead: true, ..song(Shaped::new(&[(2.0, 0.0), (23.0, 0.25), (5.0, 0.0)])) });
    let out = h.run(RATE * 32);
    assert!(h.rec.states.lock().unwrap().iter().all(|s| s.effective_end.is_none()));
    assert!((h.position() - 30.0).abs() < 0.02, "{}", h.position());
    // The 2 s of silence at its start were played.
    let first = out.iter().step_by(2).position(|v| v.abs() > 0.2).unwrap();
    assert!((first as i64 - 2 * RATE as i64).abs() < 600, "{first}");
}

#[test]
fn a_silent_start_is_skipped_when_the_song_starts_by_itself() {
    let first_sound = |parts: &[(f64, f32)], trim_lead: bool, above: f32| {
        let mut h = harness();
        h.load(Song { trim_lead, ..song(Shaped::new(parts)) });
        let out = h.run(RATE * 5);
        (out.iter().step_by(2).position(|v| v.abs() > above).unwrap(), h.position())
    };
    // 2 s of silence: skipped (but for the 20 ms before the sound, and the
    // limiter's 5 ms look-ahead).
    let (at, pos) = first_sound(&[(2.0, 0.0), (68.0, 0.25)], true, 0.2);
    assert!(at < 1500, "{at}");
    assert!((pos - 7.0).abs() < 0.05, "the clock tells the song's time: {pos}");
    // Not asked (the listener started it, or a seek): played as it is.
    let (at, _) = first_sound(&[(2.0, 0.0), (68.0, 0.25)], false, 0.2);
    assert!((at as i64 - 2 * RATE as i64).abs() < 600, "{at}");
    // At most 3 s are skipped.
    let (at, _) = first_sound(&[(5.0, 0.0), (65.0, 0.25)], true, 0.2);
    assert!((at as i64 - 2 * RATE as i64).abs() < 600, "{at}");
    // A quiet intro is music.
    let (at, _) = first_sound(&[(2.0, 0.01), (68.0, 0.25)], true, 0.005);
    assert!(at < 1500, "{at}");
    let (at, _) = first_sound(&[(2.0, 0.01), (68.0, 0.25)], true, 0.2);
    assert!((at as i64 - 2 * RATE as i64).abs() < 600, "{at}");
}

#[test]
fn the_thread_rests_when_nothing_plays_and_looks_closer_at_the_moments_that_need_it() {
    let ms = Duration::from_millis;
    let mut h = harness();
    // Nothing loaded: a few looks a second.
    assert_eq!(h.mixer.wait_hint(), ms(250));
    // A song starting: a close look until the sound is out.
    h.load(song(Synth::new(RATE, 3.0, 0.25, false)));
    assert_eq!(h.mixer.wait_hint(), ms(4));
    // Playing along: the ring holds far more than a pump's gap.
    h.run(RATE / 2);
    assert_eq!(h.mixer.wait_hint(), ms(20));
    // Paused: resting again.
    h.cmd(Cmd::Pause);
    assert_eq!(h.mixer.wait_hint(), ms(250));
    h.cmd(Cmd::Play);
    h.run(RATE / 2);
    assert_eq!(h.mixer.wait_hint(), ms(20));
    // The song's last samples are in the ring: close again, so the end is told at once.
    h.run(RATE * 2 + RATE / 2);
    let ended = h.edges().contains(&"ended");
    assert!(ended || h.mixer.wait_hint() == ms(4), "near the end: {:?}", h.mixer.wait_hint());
    h.run(RATE);
    assert!(h.edges().contains(&"ended"));
    assert_eq!(h.mixer.wait_hint(), ms(250));
}

#[test]
fn the_bands_tell_the_kick_from_the_voice_and_the_cymbals() {
    use super::mixer::Bands;
    let rate = 48_000u32;
    let tone = |hz: f32, amp: f32| -> Vec<f32> {
        (0..4096).flat_map(|i| {
            let v = amp * (2.0 * std::f32::consts::PI * hz * i as f32 / rate as f32).sin();
            [v, v]
        }).collect()
    };
    let measure = |block: &[f32]| {
        let mut bands = Bands::default();
        // The filters settle over the first half; the second is what counts.
        bands.read(&block[..4096], rate);
        bands.read(&block[4096..], rate)
    };
    let [low, mid, top] = measure(&tone(60.0, 0.5));
    assert!(low > 0.6 && low > mid * 1.5 && top < 0.1, "60 Hz: {low} {mid} {top}");
    let [low, mid, top] = measure(&tone(1000.0, 0.5));
    assert!(mid > 0.6 && mid > low * 3.0, "1 kHz: {low} {mid} {top}");
    let [low, mid, top] = measure(&tone(10_000.0, 0.5));
    assert!(top > 0.6 && low < 0.05 && top > mid, "10 kHz: {low} {mid} {top}");
    assert_eq!(measure(&vec![0.0; 8192]), [0.0; 3]);
    // Never above 1.
    assert!(measure(&tone(40.0, 1.0)).iter().all(|v| (0.0..=1.0).contains(v)));
}

/// Silence, then a loud tone from `at` seconds on.
struct Knock {
    at: f64,
    pos: u64,
}

impl PcmSource for Knock {
    fn rate(&self) -> u32 {
        RATE
    }
    fn duration(&self) -> Option<f64> {
        Some(6.0)
    }
    fn describe(&self) -> String {
        "knock".into()
    }
    fn seek(&mut self, sec: f64) -> Result<(), SourceError> {
        self.pos = (sec * RATE as f64) as u64;
        Ok(())
    }
    fn next(&mut self, out: &mut Vec<f32>) -> Result<bool, SourceError> {
        out.clear();
        if self.pos >= 6 * RATE as u64 {
            return Ok(false);
        }
        for i in self.pos..self.pos + 1024 {
            let t = i as f64 / RATE as f64;
            let v = if t < self.at { 0.0 } else { 0.5 * (t * 1000.0 * std::f64::consts::TAU).sin() as f32 };
            out.extend([v, v]);
        }
        self.pos += 1024;
        Ok(true)
    }
}

#[test]
fn a_beat_is_told_with_the_time_it_is_heard() {
    let mut h = harness();
    h.mixer.test_meter();
    h.load(song(Knock { at: 1.0, pos: 0 }));
    // What the callback played so far, and what each report said would be heard when.
    let mut told: Vec<(f64, f32)> = Vec::new();
    let mut heard_at = None;
    let mut played = 0usize;
    while played < RATE as usize * 2 {
        let out = h.run(256);
        if heard_at.is_none() {
            heard_at = out.chunks_exact(2).position(|f| f[0].abs() > 0.05).map(|i| (played + i) as f64 / RATE as f64 * 1000.0);
        }
        played += 256;
        let now = played as f64 / RATE as f64 * 1000.0;
        // What the mixer reported by itself meanwhile, and what is left.
        let mut reports: Vec<StateEvent> = std::mem::take(&mut *h.rec.states.lock().unwrap());
        reports.push(h.mixer.snapshot_event());
        for r in reports.iter().flat_map(|e| e.beat.chunks_exact(4)) {
            told.push((now + r[0] as f64, r[2]));
        }
    }
    let heard_at = heard_at.expect("the sound came out");
    let said = told.iter().find(|(_, mid)| *mid > 0.3).expect("the reading came").0;
    assert!((said - heard_at).abs() < 20.0, "heard at {heard_at} ms, told {said} ms");
    // Told in order, about one every 11 ms.
    assert!(told.windows(2).all(|w| w[1].0 >= w[0].0 - 2.0));
    assert!(told.len() > 150, "{}", told.len());
}

#[test]
fn nobody_watching_nothing_is_read() {
    let mut h = harness();
    h.load(song(Synth::new(RATE, 5.0, 0.4, false)));
    h.run(RATE / 4);
    if !super::METER_WANTED.load(Ordering::Relaxed) {
        assert!(h.mixer.snapshot_event().beat.is_empty());
    }
}

#[test]
fn the_sound_effect_sits_after_the_eq_and_off_leaves_the_song_alone() {
    use super::fx::Mode;
    let mut h = harness();
    h.load(song(Synth::new(RATE, 30.0, 0.4, false)));
    let out = h.run(RATE / 2);
    assert_eq!(out[out.len() - 2], 0.4);
    // Wide at full: a centred song keeps only its middle, times c = 1/1.3.
    h.cmd(Cmd::Fx(Mode::Wide, 100.0));
    let out = h.run(RATE);
    assert!((out[out.len() - 2] - 0.4 / 1.3).abs() < 1e-5, "{}", out[out.len() - 2]);
    // Off again: after the crossfade, the very same samples.
    h.cmd(Cmd::Fx(Mode::Off, 100.0));
    let out = h.run(RATE);
    assert!(out[out.len() - 4000..].iter().all(|v| *v == 0.4));
}

// ── speed (speed.rs) ─────────────────────────────────────────────────────────

/// The song's time in what came out, by its clock channel. The pitch going
/// along (`keep_pitch` false) leaves it a clean ramp to read.
#[test]
fn at_another_speed_the_clock_says_what_is_heard() {
    for speed in [0.5, 0.75, 1.25, 2.0] {
        for keep_pitch in [false, true] {
            let mut h = harness();
            h.cmd(Cmd::Speed(speed, keep_pitch));
            h.load(song(Synth::new(RATE, 60.0, 0.25, true)));
            let mut last = 0.0;
            for _ in 0..16 {
                let out = h.run(RATE / 4);
                let heard = clock_at(&out, out.len() / 2 - 1);
                let said = h.position();
                assert!((said - heard).abs() < 0.05, "{speed} {keep_pitch}: says {said}, plays {heard}");
                assert!(said >= last, "{speed}: back from {last} to {said}");
                last = said;
            }
            // Four seconds later the song is four seconds times the speed further.
            assert!((last - 4.0 * speed).abs() < 0.08, "{speed} {keep_pitch}: at {last}");
            // A seek lands where it was asked, at once.
            h.cmd(Cmd::Seek(30.0));
            assert!((h.last().position - 30.0).abs() < 1e-9);
            let out = h.run(RATE / 2);
            assert!((clock_at(&out, 2000) - 30.0).abs() < 0.12, "{speed} {keep_pitch}: {}", clock_at(&out, 2000));
            assert!((h.position() - (30.0 + 0.5 * speed)).abs() < 0.08, "{speed}: {}", h.position());
        }
    }
}

#[test]
fn a_change_of_speed_while_playing_neither_jumps_nor_stops() {
    let mut h = harness();
    h.load(song(Synth::new(RATE, 60.0, 0.25, true)));
    h.run(RATE);
    let mut last = h.position();
    for (speed, keep_pitch) in [(1.25, false), (0.75, false), (0.75, true), (2.0, true), (1.0, true), (0.5, false), (1.0, false)] {
        h.cmd(Cmd::Speed(speed, keep_pitch));
        for _ in 0..8 {
            let out = h.run(RATE / 8);
            let at = h.position();
            assert!(at >= last && at - last < 0.4, "{speed}: from {last} to {at}");
            assert!((at - clock_at(&out, out.len() / 2 - 1)).abs() < 0.06, "{speed}: says {at}, plays {}", clock_at(&out, out.len() / 2 - 1));
            // The level channel stays level: no gap and no click.
            assert!(out.iter().skip(1).step_by(2).all(|v| (v - 0.25).abs() < 0.02), "{speed} {keep_pitch}");
            last = at;
        }
    }
    assert!(!h.edges().contains(&"waiting"));
}

#[test]
fn at_another_speed_a_song_ends_at_its_end() {
    for (speed, keep_pitch) in [(0.5, true), (0.8, false), (1.5, true), (2.0, false)] {
        let mut h = harness();
        h.cmd(Cmd::Speed(speed, keep_pitch));
        h.load(song(Synth::new(RATE, 3.0, 0.25, false)));
        let out = h.run((RATE as f64 * (3.0 / speed + 1.0)) as u32);
        assert!(h.edges().contains(&"ended"), "{speed}: {:?}", h.edges());
        let heard = sounding(&out, 0.1) as f64 / RATE as f64;
        assert!((heard - 3.0 / speed).abs() < 0.06, "{speed} {keep_pitch}: {heard} s");
    }
}

#[test]
fn back_at_the_songs_own_speed_the_samples_are_the_songs() {
    let mut h = harness();
    h.load(song(Synth::new(RATE, 60.0, 0.4, false)));
    h.cmd(Cmd::Speed(1.5, true));
    h.run(RATE);
    h.cmd(Cmd::Speed(1.0, true));
    let out = h.run(RATE * 2);
    assert!(out[out.len() - 4000..].iter().all(|v| *v == 0.4), "{}", out[out.len() - 1]);
}

#[test]
fn the_equalizer_an_effect_another_speed_and_a_crossfade_all_at_once() {
    use super::fx::Mode;
    for mode in [Mode::EightD, Mode::Hall, Mode::Wide, Mode::Karaoke, Mode::Lofi, Mode::NextRoom] {
        for (speed, keep_pitch) in [(0.85, false), (0.75, true), (1.25, true), (1.25, false)] {
            let mut h = harness();
            h.cmd(Cmd::Eq(true, vec![12.0, 9.0, 6.0, 0.0, -6.0, 0.0, 3.0, 6.0, 9.0, 12.0]));
            h.cmd(Cmd::Fx(mode, 100.0));
            h.cmd(Cmd::Speed(speed, keep_pitch));
            h.load(song(Synth::new(RATE, 30.0, 0.5, false)));
            let mut out = h.run(RATE / 2);
            h.load(Song { fade_sec: 1.0, ..song(Synth::new(RATE, 30.0, 0.25, false)) });
            out.extend(h.run(RATE));
            // Everything changed again while it plays.
            h.cmd(Cmd::Eq(false, vec![0.0; 10]));
            h.cmd(Cmd::Fx(Mode::Off, 100.0));
            h.cmd(Cmd::Speed(1.0, true));
            out.extend(h.run(RATE));
            assert!(out.iter().all(|v| v.is_finite() && v.abs() <= 1.0), "{mode:?} {speed}");
            assert!(!h.mixer.snapshot_event().fading && !h.edges().contains(&"waiting") && !h.edges().contains(&"error"), "{mode:?} {speed}: {:?}", h.edges());
            // All off again: the second song, untouched.
            assert!(out[out.len() - 2000..].iter().all(|v| (*v - 0.25).abs() < 1e-4), "{mode:?} {speed}: {}", out[out.len() - 1]);
            let at = h.position();
            assert!(at > 1.0 && at < 2.6, "{mode:?} {speed}: {at}");
        }
    }
}

#[test]
fn stale_load_is_ignored_and_never_rewinds_token() {
    let mut h = harness();
    h.load(song(Synth::new(RATE, 30.0, 0.5, false))); // token 1
    h.load(song(Synth::new(RATE, 30.0, 0.25, false))); // token 2
    assert_eq!(h.mixer.token(), 2);

    // A stale load with token 1 arrives late: superseded, token stays 2, active song untouched.
    let stale_deck = Deck::start(Box::new(Synth::new(RATE, 30.0, 0.9, false)), None, RATE, 0.0, None, Arc::new(AtomicBool::new(false)), false);
    let stale_info = LoadInfo {
        token: 1,
        video_id: "bbbbbbbbbbb".into(),
        gain_db: 0.0,
        fade_sec: 0.0,
        start_at: 0.0,
        autoplay: true,
        length: None,
        progress: None,
        total_bytes: 0,
        deck_rate: RATE,
    };
    let (tx, mut rx) = tokio::sync::oneshot::channel();
    h.mixer.handle(Cmd::Load(stale_deck, stale_info, Some(tx)));
    let loaded = rx.try_recv().unwrap();
    assert!(loaded.superseded);
    assert_eq!(h.mixer.token(), 2);
    let out = h.run(RATE / 4);
    assert!(out[out.len() - 1000..].iter().all(|v| (*v - 0.25).abs() < 1e-4));

    // A stop with token 3 also rejects an older load (token 2).
    h.cmd(Cmd::Stop(3));
    assert_eq!(h.mixer.token(), 3);
    let late_deck = Deck::start(Box::new(Synth::new(RATE, 30.0, 0.8, false)), None, RATE, 0.0, None, Arc::new(AtomicBool::new(false)), false);
    let late_info = LoadInfo {
        token: 2,
        video_id: "ccccccccccc".into(),
        gain_db: 0.0,
        fade_sec: 0.0,
        start_at: 0.0,
        autoplay: true,
        length: None,
        progress: None,
        total_bytes: 0,
        deck_rate: RATE,
    };
    let (tx2, mut rx2) = tokio::sync::oneshot::channel();
    h.mixer.handle(Cmd::Load(late_deck, late_info, Some(tx2)));
    assert!(rx2.try_recv().unwrap().superseded);
    assert!(!h.mixer.snapshot_event().has_source);
}

#[test]
fn seek_failure_reopens_source_from_current_path() {
    struct FailSeek(Synth);
    impl PcmSource for FailSeek {
        fn rate(&self) -> u32 {
            self.0.rate()
        }
        fn duration(&self) -> Option<f64> {
            self.0.duration()
        }
        fn describe(&self) -> String {
            "fail-seek".into()
        }
        fn next(&mut self, out: &mut Vec<f32>) -> Result<bool, SourceError> {
            self.0.next(out)
        }
        fn seek(&mut self, _sec: f64) -> Result<(), SourceError> {
            Err(SourceError::Io("renamed .part file gone".into()))
        }
    }

    let reopened = Arc::new(AtomicBool::new(false));
    let flag = reopened.clone();
    let deck = Deck::start(
        Box::new(FailSeek(Synth::new(RATE, 10.0, 0.2, false))),
        Some(Box::new(move || {
            flag.store(true, Ordering::Release);
            Ok(Box::new(Synth::new(RATE, 10.0, 0.6, false)))
        })),
        RATE,
        0.0,
        None,
        Arc::new(AtomicBool::new(false)),
        false,
    );
    deck.seek(2.0, RATE);
    let mut buf = vec![0.0f32; 512 * 2];
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut got = 0;
    while Instant::now() < deadline {
        let p = deck.pull(&mut buf);
        assert!(p.error.is_none(), "unexpected seek error: {:?}", p.error);
        if p.frames > 0 {
            got = p.frames;
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(reopened.load(Ordering::Acquire), "deck should reopen via finder");
    assert!(got > 0);
    assert!((buf[0] - 0.6).abs() < 1e-4, "expected reopened source samples, got {}", buf[0]);
}
