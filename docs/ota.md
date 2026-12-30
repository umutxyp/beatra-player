# Updating the interface between releases

Beatra's pages (everything Vite builds into `dist/`: html, js, css, the 30
languages) can be updated on their own, for a version that is already out. The
program itself (`src-tauri/`) cannot: that always takes a release.

The app's side is `src-tauri/src/interface.rs`, the publishing side
`.github/workflows/ota.yml` with `scripts/interface-bundle.mjs`.

## Can this change go out this way?

Yes, if since the version's tag nothing changed in `src-tauri/`, in the
`@tauri-apps/api` version, or in the Content-Security-Policy of a page, and the
pages call no command the program lacks. The workflow checks all of this and
stops otherwise. It cannot see one thing: a Tauri API used for the first time
(a new `getCurrentWindow().…` call, say) needs a permission in
`src-tauri/capabilities/`, so it needs a release too.

Meant for small things: a wrong text or translation, a layout fault, a page
that fails, the YouTube resolver's page after a change at YouTube. What people
should hear about belongs in a release with its notes.

## Publishing one

1. Have the change on a branch whose `src-tauri/` is that of the tag. Right
   after a release that is `main`. Once `main` has moved on:

   ```sh
   git switch -c interface/0.3.26 v0.3.26
   git cherry-pick <the fixes>
   git push -u origin interface/0.3.26
   ```

2. Actions → **ota** → Run workflow, from `main`: action `publish`, the version,
   the branch, one line about it. **Dry run** is on by default: it builds, tests
   and signs, and keeps the files as the run's artifacts.

   ```sh
   gh workflow run ota.yml --ref main -f action=publish -f version=0.3.26 \
     -f ref=main -f notes="Fixes the queue's drag handle" -f dry_run=false
   ```

3. It goes to the prerelease `interface-v0.3.26`, made the first time. The
   release `v0.3.26` and `latest.json` are not touched.

Running copies look for it with their update check (at start and every four
hours) and show it **from their next start**. Settings then says
`0.3.26 · r1`; so do the diagnostic log and crash reports.

No key has to be handled: the workflow signs with the secrets the releases use
(`TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`).

## Withdrawing it

```sh
gh workflow run ota.yml --ref main -f action=withdraw -f version=0.3.26 -f dry_run=false
```

This publishes the next serial with "use the pages of the release". Copies that
see it go back from their next start. Deleting the prerelease does **not**
withdraw anything: it only stops others from getting the bundle, and the serials
would start again at 1, which copies that saw a higher one refuse. Never delete
it while that version is in use.

## What the app does

- `interface.json` holds the manifest, as text, and its signature. The manifest:
  `format` (`beatra-interface/1`), `app` (the one version it is for), `serial`,
  `created`, `use` (`bundle` or `embedded`), `notes`, and the archive's `size`,
  `sha256` and files. The archive `interface-<serial>.bin` is each file
  compressed by itself (gzip), one after another in the manifest's order.
- The signature is checked with the updater's public key, compiled into the
  app, on arrival and again on every start; the archive by its SHA-256, both
  times. Another version, a serial below the highest one seen, a file name or
  kind out of the ordinary, too large a size or a page with another
  Content-Security-Policy: refused.
- Kept in `interface/` in the app's data folder (the new one and the last one
  that worked), never unpacked to disk, served from memory.
- Each start with a bundle, the page has to report that it drew itself. If it
  says it failed, or loads and stays silent for 15 seconds, or three starts in a
  row end before it could say anything, that serial is never used again there,
  and the bundle before it, or the release's own pages, are shown at once.
- A resolver page that does not start is replaced by the release's own for the
  rest of that session.
- Another version of the app drops all bundles. So does Settings → Repair.
- Nothing is looked for with automatic updates off (unless the person presses
  Check for updates), nor ever in a copy a package manager updates (Flatpak, AUR,
  Scoop): those promise that what runs is what the package holds. Fixes reach
  them with the next release.

## Trying it locally

`npx tauri signer generate` makes a throwaway key (never the real one). Build with
`npx tauri build --debug --no-bundle --config <file>`, the file overriding
`identifier`, `plugins.updater.pubkey` and `plugins.updater.endpoints`. Make a
bundle with `scripts/interface-bundle.mjs pack`, sign `manifest.json` with
`tauri signer sign`, then `seal` (it reads the key from
`src-tauri/tauri.conf.json`). A debug build reads the feed from
`BEATRA_INTERFACE_FEED=http://127.0.0.1:<port>/`; release builds do not have that
switch. The log goes to the normal data folder whatever the identifier: run it
with another `HOME`.
