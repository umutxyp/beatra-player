//! Updates of the interface alone, between releases.
//!
//! The pages of the app (dist/: html, js, css, languages) are compiled into
//! the program. A small fix to them can also reach people as a bundle for the
//! version they already run: this module fetches it, checks it, keeps it in
//! the app's data folder and serves it instead of the compiled-in pages. The
//! program itself (all of src-tauri) changes only with a release.
//! How one is published and withdrawn: docs/ota.md.
//!
//! What is fetched is code that runs with the rights of Beatra's own pages, so:
//!
//! - It is signed with the key that signs the releases, and checked with the
//!   public key compiled into the program before anything in it is looked at,
//!   when it arrives and again on every start. What is signed is the manifest
//!   (its first field says what it is, so no other signed file passes for
//!   one), and the manifest holds the archive's SHA-256.
//! - The manifest names the one version it is for, and a serial number that
//!   only goes up: neither an older bundle nor another version's is accepted.
//! - Nothing is unpacked to disk. The archive stays one file and its pages are
//!   served from memory, so no name in it is ever a path on this computer.
//! - The pages must carry the very Content-Security-Policy of the compiled-in
//!   ones. What each window may call is decided by the program (capabilities).
//! - It comes over https from this project's releases on GitHub only; the
//!   request says which version of Beatra asks, nothing else.
//!
//! It must never leave the app broken, so a bundle is used from the next start
//! on (never under a song that plays), the page has to report that it drew
//! itself (`interface_stage`), and if it does not, the bundle is dropped for
//! good and the one before it, or the compiled-in pages, are shown at once.
//!
//! Off with automatic updates off (unless the person checks for updates), and
//! always off for a copy that a package manager updates (updater.rs, `managed`).

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, RwLock};
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};
use tauri::{AppHandle, Assets, Context, Manager, Wry};

use crate::AppState;

const APP: &str = env!("CARGO_PKG_VERSION");
/// The first thing the manifest says: what it is, and how it is written.
const FORMAT: &str = "beatra-interface/1";
const FEED: &str = "https://github.com/umutxyp/beatra-player/releases/download";
/// Where a download may come from: GitHub, and the hosts it keeps release files on.
const HOSTS: [&str; 3] = ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"];

/// The pages. A bundle holds all three and no other.
const PAGES: [&str; 3] = ["index.html", "mini.html", "extractor.html"];
const KINDS: [&str; 10] = ["html", "js", "css", "json", "woff2", "png", "webp", "jpg", "svg", "ico"];

const MAX_ENVELOPE: usize = 512 * 1024;
const MAX_ARCHIVE: u64 = 16 * 1024 * 1024;
const MAX_UNPACKED: u64 = 64 * 1024 * 1024;
const MAX_FILES: usize = 1000;

const ASK_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);

// ── what is signed ───────────────────────────────────────────────────────────

/// The published file: the manifest as text, and the signature over that text.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    manifest: String,
    signature: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Use {
    /// The pages of the archive.
    Bundle,
    /// The compiled-in pages: whatever was published before is withdrawn.
    Embedded,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    format: String,
    /// The one version of Beatra this is for.
    app: String,
    serial: u64,
    created: String,
    #[serde(rename = "use")]
    use_: Use,
    /// What it is about, for the diagnostic log.
    #[serde(default)]
    notes: String,
    /// The archive: every file compressed on its own (gzip), one after another.
    #[serde(default)]
    size: u64,
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    files: Vec<Entry>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    path: String,
    /// Bytes in the archive, then bytes once unpacked.
    packed: u64,
    size: u64,
    sha256: String,
}

/// Why something was refused, for the log.
type Refused = &'static str;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn decoded(text: &str) -> Option<String> {
    String::from_utf8(base64::engine::general_purpose::STANDARD.decode(text.trim()).ok()?).ok()
}

/// The manifest inside a published file, once its signature holds. `key` as in
/// tauri.conf.json, the signature as the Tauri CLI writes it (both base64).
fn signed_manifest(envelope: &[u8], key: &str) -> Result<Manifest, Refused> {
    if envelope.len() > MAX_ENVELOPE {
        return Err("too large");
    }
    let envelope: Envelope = serde_json::from_slice(envelope).map_err(|_| "not readable")?;
    let key = decoded(key).and_then(|k| minisign_verify::PublicKey::decode(&k).ok()).ok_or("no public key")?;
    let signature = decoded(&envelope.signature).and_then(|s| minisign_verify::Signature::decode(&s).ok()).ok_or("no signature")?;
    key.verify(envelope.manifest.as_bytes(), &signature, false).map_err(|_| "the signature does not match")?;
    parse_manifest(&envelope.manifest)
}

fn parse_manifest(text: &str) -> Result<Manifest, Refused> {
    let m: Manifest = serde_json::from_str(text).map_err(|_| "manifest not readable")?;
    if m.format != FORMAT {
        return Err("not an interface bundle");
    }
    if m.serial == 0 || m.serial > u64::from(u32::MAX) || m.created.len() > 40 || m.notes.len() > 200 {
        return Err("manifest out of bounds");
    }
    if m.use_ == Use::Embedded {
        return if m.files.is_empty() && m.size == 0 { Ok(m) } else { Err("a withdrawal with files") };
    }
    if m.size == 0 || m.size > MAX_ARCHIVE || m.files.is_empty() || m.files.len() > MAX_FILES {
        return Err("too large");
    }
    let (mut packed, mut size, mut seen) = (0u64, 0u64, HashSet::new());
    for f in &m.files {
        if !valid_path(&f.path) {
            return Err("a file name that is not allowed");
        }
        if !seen.insert(f.path.as_str()) {
            return Err("a file listed twice");
        }
        packed = packed.checked_add(f.packed).ok_or("too large")?;
        size = size.checked_add(f.size).ok_or("too large")?;
    }
    if packed != m.size || size > MAX_UNPACKED {
        return Err("sizes that do not add up");
    }
    if !PAGES.iter().all(|p| seen.contains(p)) {
        return Err("a page is missing");
    }
    Ok(m)
}

/// Plain names in plain folders, of the kinds a build makes. They are only ever
/// looked up in memory; a strange one still means something is wrong.
fn valid_path(path: &str) -> bool {
    let named = path.len() <= 200
        && path.split('/').all(|part| {
            !part.is_empty() && !part.starts_with('.') && part.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        });
    let kind = path.rsplit_once('.').map(|(_, k)| k).unwrap_or_default();
    named && KINDS.contains(&kind) && (kind != "html" || PAGES.contains(&path))
}

// ── a bundle in memory ───────────────────────────────────────────────────────

struct Bundle {
    serial: u64,
    archive: Vec<u8>,
    /// path → (where it starts, bytes in the archive, bytes unpacked, SHA-256)
    files: HashMap<String, (usize, usize, u64, String)>,
}

/// The policy each compiled-in page carries, by page.
type Policies = HashMap<&'static str, String>;

impl Bundle {
    /// Every byte of the archive is vouched for by the signed manifest.
    fn open(manifest: &Manifest, archive: Vec<u8>, policies: &Policies) -> Result<Self, Refused> {
        if manifest.use_ != Use::Bundle {
            return Err("not a bundle");
        }
        if archive.len() as u64 != manifest.size || !hex(&Sha256::digest(&archive)).eq_ignore_ascii_case(&manifest.sha256) {
            return Err("the archive is not the one that was signed");
        }
        let mut at = 0usize;
        let mut files = HashMap::with_capacity(manifest.files.len());
        for f in &manifest.files {
            let packed = f.packed as usize;
            files.insert(f.path.clone(), (at, packed, f.size, f.sha256.clone()));
            at += packed;
        }
        let bundle = Bundle { serial: manifest.serial, archive, files };
        for page in PAGES {
            let html = bundle.get(page).ok_or("a page cannot be unpacked")?;
            let html = String::from_utf8(html).map_err(|_| "a page is not text")?;
            if policy(&html).is_none() || policy(&html) != policies.get(page).map(String::as_str) {
                return Err("a page with another Content-Security-Policy");
            }
        }
        Ok(bundle)
    }

    /// Every file unpacks to exactly what the manifest says. Once, when the
    /// bundle arrives: after that the archive's own hash covers them all.
    fn check_files(&self) -> Result<(), Refused> {
        for (path, (.., sha256)) in &self.files {
            let bytes = self.get(path).ok_or("a file cannot be unpacked")?;
            if !hex(&Sha256::digest(&bytes)).eq_ignore_ascii_case(sha256) {
                return Err("a file is not the one that was signed");
            }
        }
        Ok(())
    }

    /// One file, unpacked: never more than the size it was signed with.
    fn get(&self, path: &str) -> Option<Vec<u8>> {
        let (at, packed, size, _) = self.files.get(path)?;
        let packed = self.archive.get(*at..at.checked_add(*packed)?)?;
        let mut out = Vec::with_capacity(usize::try_from(*size).ok()?);
        flate2::read::GzDecoder::new(packed).take(size + 1).read_to_end(&mut out).ok()?;
        (out.len() as u64 == *size).then_some(out)
    }
}

/// A page's Content-Security-Policy: said once, and before any script.
fn policy(html: &str) -> Option<&str> {
    const TAG: &str = "<meta http-equiv=\"Content-Security-Policy\" content=\"";
    let (before, rest) = html.split_once(TAG)?;
    let in_comment = before.rfind("<!--") > before.rfind("-->");
    if in_comment || before.to_ascii_lowercase().contains("<script") || rest.contains(TAG) {
        return None;
    }
    rest.split_once('"').map(|(policy, _)| policy)
}

// ── what is kept on disk ─────────────────────────────────────────────────────

/// interface/state.json. Another version's is worth nothing.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Record {
    app: String,
    /// The highest serial ever taken: nothing below it is accepted.
    highest: u64,
    current: Option<u64>,
    /// `current` drew itself at least once.
    proven: bool,
    /// Starts with `current` since it last drew itself.
    starts: u32,
    /// The proven bundle before it.
    previous: Option<u64>,
    /// Serials that did not work here.
    bad: Vec<u64>,
}

/// After this many starts in a row that never drew the page, a bundle is given up.
const MAX_STARTS: u32 = 3;

struct Store {
    dir: PathBuf,
    app: String,
    key: String,
    policies: Policies,
}

/// What to do with a published manifest.
#[derive(Debug, PartialEq)]
enum Offer {
    Nothing,
    Withdraw,
    Download,
}

impl Store {
    fn read(&self) -> Record {
        std::fs::read(self.dir.join("state.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Record>(&b).ok())
            .filter(|r| r.app == self.app)
            .unwrap_or_else(|| Record { app: self.app.clone(), ..Record::default() })
    }

    /// Writes the record, then removes every file it no longer speaks of
    /// (another version's bundles too).
    fn write(&self, record: &Record) -> std::io::Result<()> {
        write_whole(&self.dir, "state.json", &serde_json::to_vec(record)?)?;
        let mut keep = vec!["state.json".to_string()];
        for serial in [record.current, record.previous].into_iter().flatten() {
            keep.extend([format!("{serial}.json"), format!("{serial}.bin")]);
        }
        for file in std::fs::read_dir(&self.dir)?.flatten() {
            if !keep.iter().any(|k| *k == file.file_name().to_string_lossy()) {
                let _ = std::fs::remove_file(file.path());
            }
        }
        Ok(())
    }

    fn load(&self, serial: u64) -> Result<Bundle, Refused> {
        let envelope = read_capped(&self.dir.join(format!("{serial}.json")), MAX_ENVELOPE as u64).ok_or("its manifest is gone")?;
        let manifest = signed_manifest(&envelope, &self.key)?;
        if manifest.app != self.app || manifest.serial != serial {
            return Err("made for another version");
        }
        let archive = read_capped(&self.dir.join(format!("{serial}.bin")), manifest.size).ok_or("its archive is gone")?;
        Bundle::open(&manifest, archive, &self.policies)
    }

    /// The bundle to show and the record that goes with it. Reads only.
    fn choose(&self) -> (Option<Bundle>, Record) {
        let mut record = self.read();
        if record.current.is_some() && record.starts >= MAX_STARTS {
            log::warn!("interface: r{} never drew itself in {} starts", record.current.unwrap_or(0), record.starts);
            give_up(&mut record);
        }
        while let Some(serial) = record.current {
            match self.load(serial) {
                Ok(bundle) => return (Some(bundle), record),
                // Not held against the serial: it may be fetched again.
                Err(why) => {
                    log::warn!("interface: r{serial} cannot be used: {why}");
                    step_back(&mut record);
                }
            }
        }
        (None, record)
    }

    fn offer(&self, manifest: &Manifest, record: &Record) -> Result<Offer, Refused> {
        if manifest.app != self.app {
            return Err("made for another version");
        }
        if manifest.serial < record.highest {
            return Err("older than one already seen");
        }
        Ok(match manifest.use_ {
            Use::Embedded if record.current.is_some() || manifest.serial > record.highest => Offer::Withdraw,
            Use::Bundle if record.current != Some(manifest.serial) && !record.bad.contains(&manifest.serial) => Offer::Download,
            _ => Offer::Nothing,
        })
    }

    /// Checks a downloaded bundle through and through and keeps it for the next start.
    fn install(&self, envelope: &[u8], archive: Vec<u8>) -> Result<u64, Refused> {
        let manifest = signed_manifest(envelope, &self.key)?;
        let mut record = self.read();
        if self.offer(&manifest, &record)? != Offer::Download {
            return Err("not wanted");
        }
        let bundle = Bundle::open(&manifest, archive, &self.policies)?;
        bundle.check_files()?;
        let serial = manifest.serial;
        let kept = write_whole(&self.dir, &format!("{serial}.bin"), &bundle.archive)
            .and_then(|()| write_whole(&self.dir, &format!("{serial}.json"), envelope));
        if record.proven {
            record.previous = record.current;
        }
        record.current = Some(serial);
        record.highest = serial;
        record.proven = false;
        record.starts = 0;
        kept.and_then(|()| self.write(&record)).map_err(|_| "it could not be written")?;
        Ok(serial)
    }

    fn withdraw(&self, serial: u64) {
        let record = self.read();
        self.save(&Record { app: record.app, highest: serial.max(record.highest), bad: record.bad, ..Record::default() });
    }

    fn save(&self, record: &Record) {
        if let Err(e) = self.write(record) {
            log::warn!("interface: the record could not be written: {e}");
        }
    }
}

/// `current` is out, and what came before it is in.
fn step_back(record: &mut Record) {
    record.current = record.previous.take();
    record.proven = record.current.is_some();
    record.starts = 0;
}

fn give_up(record: &mut Record) {
    if let Some(serial) = record.current {
        record.bad.push(serial);
    }
    step_back(record);
}

/// What a repair leaves: no bundle. One that never worked here (the starts may
/// have ended early because of it) is not fetched again either.
fn repaired(mut record: Record) -> Record {
    if !record.proven {
        give_up(&mut record);
    }
    Record { current: None, previous: None, proven: false, starts: 0, ..record }
}

/// Written beside its place and moved there, so a half-written file never counts.
fn write_whole(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    std::fs::create_dir_all(dir)?;
    let part = dir.join(format!("{name}.part"));
    let mut file = std::fs::File::create(&part)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&part, dir.join(name))
}

fn read_capped(path: &Path, max: u64) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    std::fs::File::open(path).ok()?.take(max + 1).read_to_end(&mut out).ok()?;
    (out.len() as u64 <= max).then_some(out)
}

// ── serving the pages ────────────────────────────────────────────────────────

struct Shared {
    store: Store,
    /// The bundle shown, if any.
    shown: RwLock<Option<Arc<Bundle>>>,
    /// The record as `choose` left it, until `begin` writes it down.
    record: Mutex<Record>,
    /// The bundle's stream resolver did not start: the compiled-in one is used.
    own_resolver: AtomicBool,
    /// This start's page has been judged; only then are new bundles looked for.
    settled: AtomicBool,
    checking: tokio::sync::Mutex<()>,
}

static SHARED: OnceLock<Shared> = OnceLock::new();
static REVISION: AtomicU64 = AtomicU64::new(0);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// The serial of the bundle shown; none with the compiled-in pages.
pub fn revision() -> Option<u64> {
    Some(REVISION.load(Ordering::Relaxed)).filter(|r| *r > 0)
}

/// The version for people and reports: "0.3.26", or "0.3.26 · r2".
pub fn version() -> String {
    revision().map_or_else(|| APP.to_string(), |r| format!("{APP} · r{r}"))
}

/// The app's pages: the bundle's when there is one, else the compiled-in ones.
struct Pages(Box<dyn Assets<Wry>>);

impl Assets<Wry> for Pages {
    fn setup(&self, app: &tauri::App) {
        self.0.setup(app);
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        let path = key.as_ref().trim_start_matches('/');
        if let Some(shared) = SHARED.get() {
            let own = path == "extractor.html" && shared.own_resolver.load(Ordering::Relaxed);
            let shown = shared.shown.read().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(bytes) = shown.filter(|_| !own).and_then(|b| b.get(path)) {
                return Some(Cow::Owned(bytes));
            }
        }
        self.0.get(key)
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.0.iter()
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        self.0.csp_hashes(html_path)
    }
}

fn show(shared: &Shared, bundle: Option<Bundle>) {
    REVISION.store(bundle.as_ref().map_or(0, |b| b.serial), Ordering::Relaxed);
    *shared.shown.write().unwrap_or_else(|e| e.into_inner()) = bundle.map(Arc::new);
}

/// Before the app is built: picks the pages this start shows. Only reads (a
/// second copy of Beatra, about to hand over to the first, comes through here).
pub fn prepare(mut context: Context) -> Context {
    // `tauri dev` shows the dev server's pages.
    if tauri::is_dev() || crate::updater::managed().is_some() {
        return context;
    }
    let key = context.config().plugins.0.get("updater").and_then(|u| u.get("pubkey")).and_then(|k| k.as_str()).map(str::to_string);
    let (Some(key), Some(dir)) = (key, crate::devlog::data_dir()) else { return context };
    let mut policies = Policies::new();
    for page in PAGES {
        let html = context.assets().get(&AssetKey::from(page)).map(|b| String::from_utf8_lossy(&b).into_owned());
        if let Some(p) = html.as_deref().and_then(policy) {
            policies.insert(page, p.to_string());
        }
    }
    let store = Store { dir: dir.join("interface"), app: APP.into(), key, policies };
    let (bundle, record) = store.choose();
    let shared = Shared {
        store,
        shown: RwLock::new(None),
        record: Mutex::new(record),
        own_resolver: AtomicBool::new(false),
        settled: AtomicBool::new(false),
        checking: tokio::sync::Mutex::new(()),
    };
    show(&shared, bundle);
    if SHARED.set(shared).is_ok() {
        // An empty stand-in while the compiled-in pages move into `Pages`.
        let embedded = context.set_assets(Box::new(NoPages));
        context.set_assets(Box::new(Pages(embedded)));
    }
    context
}

struct NoPages;

impl Assets<Wry> for NoPages {
    fn get(&self, _: &AssetKey) -> Option<Cow<'_, [u8]>> {
        None
    }
    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }
    fn csp_hashes(&self, _: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

/// In setup, before the first window: this is the copy that runs. With
/// `repair` (asked for, or after two starts that ended at once) the bundles are
/// dropped: the compiled-in pages always work.
pub fn begin(app: &AppHandle, repair: bool) {
    let Some(shared) = SHARED.get() else { return };
    let mut record = lock(&shared.record);
    if repair && record.current.is_some() {
        log::warn!("interface: back to the pages of the release (repair)");
        *record = repaired(record.clone());
        show(shared, None);
    }
    let shown = revision();
    if shown.is_some() {
        record.starts += 1;
    }
    // Nothing kept and nothing to keep: no folder is made.
    if shared.store.dir.exists() {
        shared.store.save(&record);
    }
    drop(record);
    match shown {
        Some(serial) => {
            log::info!("interface: r{serial}");
            tauri::async_runtime::spawn(watch(app.clone(), shared));
        }
        None => shared.settled.store(true, Ordering::Release),
    }
}

/// A normal quit before the page was judged is not the bundle's fault.
pub fn end() {
    let Some(shared) = SHARED.get().filter(|s| !s.settled.load(Ordering::Acquire)) else { return };
    let mut record = lock(&shared.record);
    if record.starts > 0 {
        record.starts -= 1;
        shared.store.save(&record);
    }
}

// ── did it work? ─────────────────────────────────────────────────────────────

/// What the page last said, and whether its document has loaded.
static STAGE: AtomicU8 = AtomicU8::new(WAITING);
static LOADED: AtomicBool = AtomicBool::new(false);
const WAITING: u8 = 0;
/// All its code is there and ran; it waits for the settings and the sign-in.
const RUNNING: u8 = 1;
const DRAWN: u8 = 2;
const FAILED: u8 = 3;

/// A module script has run by the time the document counts as loaded, so a
/// page that says nothing this many seconds after that will not say anything.
const SILENT_AFTER_LOAD: u32 = 15;
/// The web view itself may take long to start on a slow computer.
const SILENT_AT_ALL: u32 = 90;
/// Once it runs it may wait as long as it takes for the system's question about
/// the keychain. After this it is let be, unproven.
const UNDECIDED: u32 = 600;

#[derive(Debug, PartialEq)]
enum Verdict {
    Wait,
    Good,
    Undecided,
    Bad(&'static str),
}

/// `seconds` since the page was opened, `since_load` since it was loaded.
fn verdict(stage: u8, seconds: u32, since_load: u32) -> Verdict {
    match stage {
        DRAWN => Verdict::Good,
        FAILED => Verdict::Bad("it reported a failure"),
        RUNNING if seconds >= UNDECIDED => Verdict::Undecided,
        RUNNING => Verdict::Wait,
        _ if since_load >= SILENT_AFTER_LOAD => Verdict::Bad("it loaded but does not run"),
        _ if seconds >= SILENT_AT_ALL => Verdict::Bad("it never loaded"),
        _ => Verdict::Wait,
    }
}

/// Counted in ticks, not by the clock: a computer that slept did not wait.
async fn judged() -> Verdict {
    let (mut seconds, mut since_load) = (0, 0);
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        seconds += 1;
        if LOADED.load(Ordering::Acquire) {
            since_load += 1;
        }
        match verdict(STAGE.load(Ordering::Acquire), seconds, since_load) {
            Verdict::Wait => {}
            done => return done,
        }
    }
}

async fn watch(app: AppHandle, shared: &'static Shared) {
    while let Some(serial) = revision() {
        match judged().await {
            Verdict::Bad(why) => {
                log::error!("interface: r{serial} does not work: {why}");
                back(&app, shared);
            }
            done => {
                if done == Verdict::Good {
                    log::info!("interface: r{serial} works");
                    let mut record = lock(&shared.record);
                    record.proven = true;
                    record.starts = 0;
                    shared.store.save(&record);
                }
                shared.settled.store(true, Ordering::Release);
                return;
            }
        }
    }
    // Back on the compiled-in pages, which report the same way. If even they
    // stay silent the web view itself is stuck; a fresh start is on them alone.
    if let Verdict::Bad(why) = judged().await {
        log::error!("interface: the release's own pages do not show either ({why}): starting again");
        crate::relaunch::restart(&app);
    }
    shared.settled.store(true, Ordering::Release);
}

/// The shown bundle out, the one before it or the compiled-in pages in, at once.
fn back(app: &AppHandle, shared: &Shared) {
    {
        let mut record = lock(&shared.record);
        give_up(&mut record);
        shared.store.save(&record);
        let (bundle, mut next) = shared.store.choose();
        next.starts = u32::from(bundle.is_some());
        shared.store.save(&next);
        *record = next;
        show(shared, bundle);
    }
    STAGE.store(WAITING, Ordering::Release);
    LOADED.store(false, Ordering::Release);
    reopen_resolver(app);
    if let Some(mini) = app.get_webview_window("mini") {
        let _ = mini.reload();
    }
    if let Some(main) = app.get_webview_window("main") {
        if let Err(e) = main.reload() {
            log::error!("interface: the window could not be loaded again: {e}");
        }
    }
}

fn reopen_resolver(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("extractor") {
        let _ = window.destroy();
    }
}

/// The stream resolver's page did not start (extractor.rs). If it is a bundle's,
/// the compiled-in one takes its place until Beatra is started again.
pub fn resolver_failed(app: &AppHandle) {
    let Some(shared) = SHARED.get().filter(|_| revision().is_some()) else { return };
    if !shared.own_resolver.swap(true, Ordering::AcqRel) {
        log::error!("interface: the resolver of r{} does not start, the release's own takes over", revision().unwrap_or(0));
        reopen_resolver(app);
    }
}

/// The main window's document finished loading (windows.rs).
pub fn page_loaded(_: &tauri::WebviewWindow, payload: &tauri::webview::PageLoadPayload<'_>) {
    if payload.event() == tauri::webview::PageLoadEvent::Finished {
        LOADED.store(true, Ordering::Release);
    }
}

/// The page tells how far it got (src/lib/interface.ts).
#[tauri::command]
pub fn interface_stage(stage: String) {
    let stage = match stage.as_str() {
        "running" => RUNNING,
        "drawn" => DRAWN,
        "failed" => FAILED,
        _ => return,
    };
    // Drawn and failed are final, and nothing goes backwards.
    let now = STAGE.load(Ordering::Acquire);
    if now < DRAWN && stage > now {
        STAGE.store(stage, Ordering::Release);
    }
}

// ── looking for a new one ────────────────────────────────────────────────────

/// The folder on GitHub with this version's bundles, ending in a slash.
fn feed() -> String {
    // Development aid, not in release builds: a feed on this computer.
    #[cfg(debug_assertions)]
    if let Ok(url) = std::env::var("BEATRA_INTERFACE_FEED") {
        if url.starts_with("http://127.0.0.1:") {
            return url;
        }
    }
    format!("{FEED}/interface-v{APP}/")
}

fn allowed(url: &url::Url) -> bool {
    url.scheme() == "https" && url.port().is_none() && url.host_str().is_some_and(|h| HOSTS.contains(&h))
}

fn client(feed: &str) -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(format!("BeatraDesktop/{APP}"))
        .https_only(feed.starts_with("https:"))
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() > 3 {
                attempt.error("too many redirects")
            } else if allowed(attempt.url()) {
                attempt.follow()
            } else {
                attempt.error("a redirect to another host")
            }
        }))
        .build()
}

/// At most `max` bytes of an address; `None` when there is nothing there.
async fn fetch(client: &reqwest::Client, url: String, max: u64, timeout: Duration) -> Result<Option<Vec<u8>>, Refused> {
    let mut answer = client.get(url).timeout(timeout).send().await.map_err(|_| "no connection")?;
    if answer.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !answer.status().is_success() {
        return Err("the server did not answer as expected");
    }
    let mut out = Vec::new();
    while let Some(chunk) = answer.chunk().await.map_err(|_| "the connection broke")? {
        if (out.len() + chunk.len()) as u64 > max {
            return Err("too large");
        }
        out.extend_from_slice(&chunk);
    }
    Ok(Some(out))
}

/// Along with the updater's own check (updater.rs), which leaves package-managed
/// copies out. `asked`: the person pressed Check for updates.
pub async fn check(app: &AppHandle, asked: bool) {
    let Some(shared) = SHARED.get() else { return };
    if !(asked || app.state::<AppState>().settings.get().auto_update) || !shared.settled.load(Ordering::Acquire) {
        return;
    }
    let Ok(_one_at_a_time) = shared.checking.try_lock() else { return };
    if let Err(why) = look(shared).await {
        log::warn!("interface: no update taken: {why}");
    }
}

async fn look(shared: &'static Shared) -> Result<(), Refused> {
    let feed = feed();
    let client = client(&feed).map_err(|_| "no client")?;
    let Some(envelope) = fetch(&client, format!("{feed}interface.json"), MAX_ENVELOPE as u64, ASK_TIMEOUT).await? else {
        return Ok(());
    };
    let store = &shared.store;
    let manifest = signed_manifest(&envelope, &store.key)?;
    let serial = manifest.serial;
    match store.offer(&manifest, &store.read())? {
        Offer::Nothing => {}
        Offer::Withdraw => {
            store.withdraw(serial);
            log::info!("interface: withdrawn (r{serial}); the release's own pages from the next start");
        }
        Offer::Download => {
            log::info!("interface: r{serial} of {} found, downloading {} KB", manifest.created, manifest.size / 1024);
            let archive = fetch(&client, format!("{feed}interface-{serial}.bin"), manifest.size, DOWNLOAD_TIMEOUT).await?.ok_or("its archive is not there")?;
            tauri::async_runtime::spawn_blocking(move || store.install(&envelope, archive)).await.map_err(|_| "it could not be written")??;
            log::info!("interface: r{serial} is ready for the next start: {}", manifest.notes);
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "interface_tests.rs"]
mod tests;
