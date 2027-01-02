//! Starting Beatra again from within: after an update, from Settings → Repair,
//! or when the interface is stuck.
//!
//! On macOS Tauri opens the new copy while this one is still there. The Dock
//! then sees two apps: the new one gets an icon of its own next to the one the
//! person keeps in the Dock, and that second icon stays. So there a small
//! helper waits until this process has ended and only then opens the app.
//! Windows and Linux restart the way Tauri does.

use tauri::AppHandle;

/// Ends this copy the normal way (`before_exit` runs) and starts Beatra again.
pub fn restart(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    if let Some(bundle) = std::env::current_exe().ok().as_deref().and_then(bundle_of) {
        let args = std::env::args_os().skip(1);
        match after_exit(std::process::id(), OPEN, &bundle, args).spawn() {
            Ok(_) => return app.exit(0),
            Err(e) => log::error!("restart: no helper ({e}), leaving it to Tauri"),
        }
    }
    app.restart()
}

#[cfg(target_os = "macos")]
const OPEN: &str = "/usr/bin/open";

/// `$1` the process to wait for, `$2` what opens the app, `$3` the app, then its
/// arguments. At most 30 s: a copy that will not end is only brought to the
/// front. The short pause lets the system note the end; if `open` still finds
/// the old copy it fails, and is asked once more.
#[cfg(target_os = "macos")]
const WAIT_THEN_OPEN: &str = r#"pid=$1; open=$2; app=$3; shift 3
n=0; while kill -0 "$pid" 2>/dev/null && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done
sleep 0.3; "$open" "$app" --args "$@" || { sleep 1; "$open" "$app" --args "$@"; }"#;

/// The .app this program is in. None outside one (a development build).
#[cfg(target_os = "macos")]
fn bundle_of(exe: &std::path::Path) -> Option<std::path::PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    (macos.ends_with("Contents/MacOS") && bundle.extension().is_some_and(|e| e == "app")).then(|| bundle.to_path_buf())
}

/// The helper, in a process group of its own so that it outlives this one. The
/// paths and arguments are handed over as arguments, never as shell text.
#[cfg(target_os = "macos")]
fn after_exit(pid: u32, open: &str, bundle: &std::path::Path, args: impl Iterator<Item = std::ffi::OsString>) -> std::process::Command {
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;
    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.args(["-c", WAIT_THEN_OPEN, "beatra-restart", &pid.to_string(), open]).arg(bundle).args(args);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0);
    cmd
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn only_an_app_bundle_is_opened() {
        assert_eq!(bundle_of(Path::new("/Applications/Beatra.app/Contents/MacOS/Beatra")).as_deref(), Some(Path::new("/Applications/Beatra.app")));
        assert_eq!(bundle_of(Path::new("/x/target/debug/Beatra")), None);
        assert_eq!(bundle_of(Path::new("/x/Beatra/Contents/MacOS/Beatra")), None);
    }

    /// Opened only after the old process has ended, once, with the arguments as they were.
    #[test]
    fn the_app_opens_after_the_old_copy_has_ended() {
        let dir = std::env::temp_dir().join(format!("beatra-relaunch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (open, log) = (dir.join("open"), dir.join("log"));
        std::fs::write(&open, format!("#!/bin/sh\nkill -0 $OLD 2>/dev/null && echo alive >> '{0}'\nprintf '%s\\n' \"$@\" >> '{0}'\n", log.display())).unwrap();
        std::fs::set_permissions(&open, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let mut old = std::process::Command::new("/bin/sleep").arg("1").spawn().unwrap();
        let app = Path::new("/Apps/My $(touch x) Beatra.app");
        let args = ["--a b", "'; exit"].map(std::ffi::OsString::from);
        let mut helper = after_exit(old.id(), open.to_str().unwrap(), app, args.into_iter()).env("OLD", old.id().to_string()).spawn().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(500));
        assert!(!log.exists(), "opened while the old copy was still there");
        old.wait().unwrap();
        assert!(helper.wait().unwrap().success());
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "/Apps/My $(touch x) Beatra.app\n--args\n--a b\n'; exit\n");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
