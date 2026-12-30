//! Tests for interface.rs. The signed files under tests-data/interface were made by
//! scripts/interface-bundle.mjs and signed by the Tauri CLI with a key made
//! for them and thrown away: version 9.9.9, serials 1 to 3, a withdrawal (4),
//! one for 9.9.8 and one whose pages have another policy (both serial 9).

use super::*;

const KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDQ3MzcxNkEwMDAzNUIxQ0UKUldUT3NUVUFvQlkzUjMxY2hHODA4YzJza1g1MlFEdWFuU3JSNWYxaFBHZEU1WnVRcWt0QVFxVlUK";

macro_rules! signed {
    ($name:literal) => {
        include_bytes!(concat!("../tests-data/interface/", $name, ".json")).as_slice()
    };
}
macro_rules! archive {
    ($name:literal) => {
        include_bytes!(concat!("../tests-data/interface/", $name, ".bin")).to_vec()
    };
}

/// A store in a folder of its own, removed when the test ends.
struct Temp(Store);

impl Temp {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("beatra-interface-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let policies = PAGES.iter().map(|p| (*p, "default-src 'self'".to_string())).collect();
        Temp(Store { dir, app: "9.9.9".into(), key: KEY.into(), policies })
    }
    fn files(&self) -> Vec<String> {
        let mut names: Vec<_> = std::fs::read_dir(&self.0.dir).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }
    /// What a start does with a bundle that drew itself.
    fn works(&self) {
        let (_, mut record) = self.0.choose();
        record.proven = true;
        record.starts = 0;
        self.0.save(&record);
    }
    fn shown(&self) -> Option<u64> {
        self.0.choose().0.map(|b| b.serial)
    }
}

impl std::ops::Deref for Temp {
    type Target = Store;
    fn deref(&self) -> &Store {
        &self.0
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0.dir);
    }
}

fn manifest(change: impl FnOnce(&mut serde_json::Value)) -> Result<Manifest, Refused> {
    let envelope: serde_json::Value = serde_json::from_slice(signed!("r1")).unwrap();
    let mut m = serde_json::from_str(envelope["manifest"].as_str().unwrap()).unwrap();
    change(&mut m);
    parse_manifest(&m.to_string())
}

#[test]
fn a_signed_bundle_is_taken_and_served() {
    let s = Temp::new("taken");
    assert_eq!(s.shown(), None);
    assert_eq!(s.install(signed!("r1"), archive!("r1")), Ok(1));
    let (bundle, record) = s.choose();
    let bundle = bundle.unwrap();
    assert_eq!((bundle.serial, record.proven, record.highest), (1, false, 1));
    assert!(String::from_utf8(bundle.get("index.html").unwrap()).unwrap().contains("index.html 1"));
    assert_eq!(bundle.get("assets/app-1.js").unwrap().len(), 15 * 200);
    assert!(bundle.get("../state.json").is_none() && bundle.get("nothing.js").is_none());
    assert_eq!(s.files(), ["1.bin", "1.json", "state.json"]);
}

#[test]
fn a_changed_manifest_or_signature_is_refused() {
    let text = String::from_utf8(signed!("r1").to_vec()).unwrap();
    assert!(signed_manifest(text.as_bytes(), KEY).is_ok());
    for (from, to) in [("9.9.9", "9.9.8"), (r#"\"serial\":1"#, r#"\"serial\":7"#), ("a test", "a tesT")] {
        let changed = text.replacen(from, to, 1);
        assert_ne!(changed, text, "{from}");
        assert_eq!(signed_manifest(changed.as_bytes(), KEY).err(), Some("the signature does not match"));
    }
    // Another signature by the same key, and the right one under another key.
    let mut mixed: serde_json::Value = serde_json::from_slice(signed!("r1")).unwrap();
    let other: serde_json::Value = serde_json::from_slice(signed!("r2")).unwrap();
    mixed["signature"] = other["signature"].clone();
    assert_eq!(signed_manifest(mixed.to_string().as_bytes(), KEY).err(), Some("the signature does not match"));
    let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let real = conf["plugins"]["updater"]["pubkey"].as_str().unwrap();
    assert_eq!(signed_manifest(signed!("r1"), real).err(), Some("the signature does not match"));
    assert!(signed_manifest(signed!("r1"), "").is_err());
    assert!(signed_manifest(b"{}", KEY).is_err());
    assert_eq!(signed_manifest(&vec![b' '; MAX_ENVELOPE + 1], KEY).err(), Some("too large"));
}

#[test]
fn a_changed_archive_is_refused() {
    let s = Temp::new("archive");
    let mut bytes = archive!("r1");
    bytes[20] ^= 1;
    assert!(s.install(signed!("r1"), bytes).is_err());
    assert!(s.install(signed!("r1"), archive!("r2")).is_err());
    let mut longer = archive!("r1");
    longer.push(0);
    assert!(s.install(signed!("r1"), longer).is_err());
    assert_eq!(s.shown(), None);
}

#[test]
fn only_this_version_and_only_forward() {
    let s = Temp::new("forward");
    assert_eq!(s.install(signed!("other-version"), archive!("other-version")), Err("made for another version"));
    assert_eq!(s.install(signed!("r2"), archive!("r2")), Ok(2));
    assert_eq!(s.install(signed!("r1"), archive!("r1")), Err("older than one already seen"));
    assert_eq!(s.install(signed!("r2"), archive!("r2")), Err("not wanted"));
    assert_eq!(s.install(signed!("r3"), archive!("r3")), Ok(3));
    // Never proven, r2 is not kept to fall back on.
    assert_eq!(s.files(), ["3.bin", "3.json", "state.json"]);
}

#[test]
fn another_policy_is_refused() {
    let s = Temp::new("policy");
    assert_eq!(s.install(signed!("other-policy"), archive!("other-policy")), Err("a page with another Content-Security-Policy"));
    let tag = |p: &str| format!("<meta http-equiv=\"Content-Security-Policy\" content=\"{p}\" />");
    assert_eq!(policy(&tag("a")), Some("a"));
    assert_eq!(policy(&format!("{}{}", tag("a"), tag("b"))), None);
    assert_eq!(policy(&format!("<SCRIPT src=x></SCRIPT>{}", tag("a"))), None);
    assert_eq!(policy(&format!("<!-- {} -->", tag("a"))), None);
    assert_eq!(policy(&format!("<!-- why --> {}", tag("a"))), Some("a"));
    assert_eq!(policy("<title>x</title>"), None);
}

#[test]
fn names_and_sizes_out_of_bounds_are_refused() {
    assert!(manifest(|_| {}).is_ok());
    for path in ["../x.js", "/x.js", "a//x.js", "a/../x.js", "C:\\x.js", "a\\x.js", ".x.js", "a/.x.js", "x.exe", "x", "x.js ", "other.html", "a/index.html", "%2e%2e/x.js", "x\0.js", ""] {
        assert!(manifest(|m| m["files"][0]["path"] = path.into()).is_err(), "{path:?}");
    }
    let listed_twice = |m: &mut serde_json::Value| {
        let again = m["files"][1].clone();
        m["size"] = (m["size"].as_u64().unwrap() + again["packed"].as_u64().unwrap()).into();
        m["files"].as_array_mut().unwrap().push(again);
    };
    assert_eq!(manifest(listed_twice).err(), Some("a file listed twice"));
    assert!(manifest(|m| m["files"][0]["size"] = (MAX_UNPACKED + 1).into()).is_err());
    assert!(manifest(|m| m["files"][0]["packed"] = u64::MAX.into()).is_err());
    assert!(manifest(|m| m["size"] = (MAX_ARCHIVE + 1).into()).is_err());
    assert!(manifest(|m| m["serial"] = 0.into()).is_err());
    assert!(manifest(|m| m["format"] = "something else".into()).is_err());
    assert!(manifest(|m| m["surprise"] = 1.into()).is_err());
    assert!(manifest(|m| m["use"] = "embedded".into()).is_err());
    assert!(manifest(|m| {
        m["files"].as_array_mut().unwrap().retain(|f| f["path"] != "mini.html")
    })
    .is_err());
}

#[test]
fn a_file_never_unpacks_past_its_size() {
    use std::io::Write;
    let mut packed = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    packed.write_all(&vec![0; 5_000_000]).unwrap();
    let archive = packed.finish().unwrap();
    let with_size = |size| Bundle { serial: 1, files: HashMap::from([("x.js".into(), (0, archive.len(), size, String::new()))]), archive: archive.clone() };
    assert!(with_size(1000).get("x.js").is_none());
    assert!(with_size(5_000_001).get("x.js").is_none());
    assert_eq!(with_size(5_000_000).get("x.js").map(|b| b.len()), Some(5_000_000));
}

#[test]
fn one_that_fails_gives_way_to_the_one_before_it() {
    let s = Temp::new("fails");
    s.install(signed!("r1"), archive!("r1")).unwrap();
    s.works();
    s.install(signed!("r2"), archive!("r2")).unwrap();
    assert_eq!(s.files(), ["1.bin", "1.json", "2.bin", "2.json", "state.json"]);
    let mut record = s.read();
    give_up(&mut record);
    s.save(&record);
    assert_eq!(s.shown(), Some(1));
    // It is not taken again, nor is anything below it; the next one is.
    assert_eq!(s.install(signed!("r2"), archive!("r2")), Err("not wanted"));
    assert_eq!(s.install(signed!("r3"), archive!("r3")), Ok(3));
    let mut record = s.read();
    give_up(&mut record);
    give_up(&mut record);
    s.save(&record);
    assert_eq!((s.shown(), s.read().bad), (None, vec![2, 3, 1]));
    assert_eq!(s.files(), ["state.json"]);
}

#[test]
fn one_that_ends_every_start_is_given_up() {
    let s = Temp::new("starts");
    s.install(signed!("r1"), archive!("r1")).unwrap();
    for _ in 0..MAX_STARTS {
        let (bundle, mut record) = s.choose();
        assert!(bundle.is_some());
        record.starts += 1;
        s.save(&record);
    }
    let (bundle, record) = s.choose();
    assert!(bundle.is_none());
    assert_eq!(record.bad, [1]);
}

#[test]
fn a_repair_drops_them_all() {
    let s = Temp::new("repair");
    s.install(signed!("r1"), archive!("r1")).unwrap();
    s.works();
    // One that worked may come back; one that never did may not.
    let after = repaired(s.read());
    assert_eq!((after.current, after.highest, after.bad), (None, 1, vec![]));
    s.install(signed!("r2"), archive!("r2")).unwrap();
    s.save(&repaired(s.read()));
    assert_eq!((s.shown(), s.read().bad), (None, vec![2]));
    assert_eq!(s.files(), ["state.json"]);
}

#[test]
fn damaged_files_fall_back_and_can_be_fetched_again() {
    let s = Temp::new("damaged");
    s.install(signed!("r1"), archive!("r1")).unwrap();
    s.works();
    s.install(signed!("r2"), archive!("r2")).unwrap();
    std::fs::write(s.dir.join("2.bin"), b"nothing").unwrap();
    let (bundle, record) = s.choose();
    assert_eq!(bundle.map(|b| b.serial), Some(1));
    s.save(&record);
    assert_eq!(s.install(signed!("r2"), archive!("r2")), Ok(2));
    // Swapped on disk for another signed one: the name does not match.
    std::fs::write(s.dir.join("2.json"), signed!("r3")).unwrap();
    std::fs::write(s.dir.join("2.bin"), archive!("r3")).unwrap();
    assert!(s.load(2).is_err());
    std::fs::write(s.dir.join("state.json"), b"{").unwrap();
    assert_eq!(s.shown(), None);
}

#[test]
fn a_withdrawal_goes_back_to_the_release() {
    let s = Temp::new("withdrawn");
    s.install(signed!("r3"), archive!("r3")).unwrap();
    let m = signed_manifest(signed!("withdrawn"), KEY).unwrap();
    assert_eq!(s.offer(&m, &s.read()), Ok(Offer::Withdraw));
    s.withdraw(m.serial);
    assert_eq!((s.shown(), s.read().highest), (None, 4));
    assert_eq!(s.offer(&m, &s.read()), Ok(Offer::Nothing));
    assert!(s.install(signed!("r3"), archive!("r3")).is_err());
}

#[test]
fn another_version_of_the_app_drops_everything() {
    let mut s = Temp::new("version");
    s.install(signed!("r1"), archive!("r1")).unwrap();
    s.0.app = "9.9.10".into();
    let (bundle, record) = s.choose();
    assert!(bundle.is_none());
    assert_eq!(record, Record { app: "9.9.10".into(), ..Record::default() });
    s.save(&record);
    assert_eq!(s.files(), ["state.json"]);
}

#[test]
fn the_page_is_judged() {
    assert_eq!(verdict(WAITING, 5, 0), Verdict::Wait);
    assert_eq!(verdict(WAITING, 40, SILENT_AFTER_LOAD - 1), Verdict::Wait);
    assert!(matches!(verdict(WAITING, 40, SILENT_AFTER_LOAD), Verdict::Bad(_)));
    assert!(matches!(verdict(WAITING, SILENT_AT_ALL, 0), Verdict::Bad(_)));
    // Waiting for the keychain's question takes as long as it takes.
    assert_eq!(verdict(RUNNING, UNDECIDED - 1, 500), Verdict::Wait);
    assert_eq!(verdict(RUNNING, UNDECIDED, 500), Verdict::Undecided);
    assert_eq!(verdict(DRAWN, 1, 1), Verdict::Good);
    assert!(matches!(verdict(FAILED, 1, 1), Verdict::Bad(_)));
}

#[test]
fn downloads_stay_on_github() {
    let ok = |u: &str| allowed(&url::Url::parse(u).unwrap());
    assert!(ok("https://github.com/umutxyp/beatra-player/releases/download/interface-v1.0.0/interface.json"));
    assert!(ok("https://release-assets.githubusercontent.com/x?sig=y"));
    for u in ["http://github.com/x", "https://github.com:8443/x", "https://github.com.example.org/x", "https://raw.githubusercontent.com/x", "https://example.org/"] {
        assert!(!ok(u), "{u}");
    }
}

/// What the build puts into the app has to be accepted by the app.
#[test]
fn the_real_pages_have_a_policy() {
    for html in [include_str!("../../index.html"), include_str!("../../mini.html"), include_str!("../../extractor.html")] {
        assert!(policy(html).is_some_and(|p| p.contains("base-uri 'none'")));
    }
}
