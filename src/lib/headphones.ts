// Headphones set themselves up: when the music moves to an output whose name
// (on macOS also its model number) says which headphones it is, their
// correction comes on, with a notice and an Undo. Where the name leaves a few
// possible, the listener is asked once. What is decided is in
// headphones-core.ts; this is the part that looks, shows and saves.

import { listen } from "@tauri-apps/api/event"
import { openSettingsAt, settingsStore, toast, updateSettings } from "./app"
import { chooseHeadphone, headphoneStep, readHeadphone, readModels, removeHeadphone, type HeadphoneModel, type OutputInfo } from "./headphones-core"
import { devlog } from "./devlog"
import { fill, t as dict } from "./i18n"
import { ipc } from "./ipc"

/** A question stays long enough to go and look at the box. */
const ASK_MS = 20_000
/** The notice that a correction came on. */
const FOUND_MS = 10_000

/** The list is read once, when it is first needed: it is long. */
let models: Promise<HeadphoneModel[]> | null = null
export function loadModels(): Promise<HeadphoneModel[]> {
  models ??= import("../data/headphones.txt?raw").then((m) => readModels(m.default))
  models.catch(() => (models = null))
  return models
}

/** The name as people say it: without how it was measured. */
const shown = (name: string) => name.replace(/\s*\([^)]{3,}\)/g, "")

const visible = () => document.visibilityState === "visible"

async function look() {
  const s = settingsStore.get()
  if (!s?.enhance) return
  const out = await ipc.audioOutputInfo().catch(() => null)
  if (!out) return
  // The list is read only for headphones not met before.
  let needed = false
  const now = settingsStore.get() ?? s
  let step = headphoneStep(now, out, () => {
    needed = true
    return []
  })
  if (needed) {
    const list = await loadModels()
    step = headphoneStep(settingsStore.get() ?? now, out, () => list)
  }
  const { patch, found, ask } = step
  // A question nobody sees is asked when the window is back.
  if (!patch || (ask && !visible())) return
  await updateSettings(patch)
  if (found) {
    devlog.info("headphones:", found.name)
    whenVisible(() => announce(out, shown(found.name)))
  } else if (ask) question(out, ask)
}

function announce(out: OutputInfo, name: string) {
  // Gone meanwhile (another output, or taken off in Settings): nothing to say.
  if (settingsStore.get()?.headphoneOutput !== out.id || !settingsStore.get()?.headphone) return
  const t = dict()
  toast(fill(t.enhance.found, { name }), {
    kind: "success",
    stay: FOUND_MS,
    action: {
      label: t.undo,
      run: () => {
        const s = settingsStore.get()
        if (s?.headphone && s.headphoneOutput === out.id) void updateSettings(removeHeadphone(s, out.id))
      },
    },
  })
}

function question(out: OutputInfo, ask: HeadphoneModel[]) {
  const t = dict()
  toast(t.enhance.searchTitle, {
    stay: ASK_MS,
    // A notice has room for two buttons; with more models possible, Settings has them all.
    actions:
      ask.length > 2
        ? [{ label: t.enhance.choose, run: () => openSettingsAt("headphones") }]
        : ask.map((m) => ({
            label: shown(m.name),
            run: () => {
              const s = settingsStore.get()
              if (s) void updateSettings(chooseHeadphone(s, out, readHeadphone(m)))
            },
          })),
  })
}

function whenVisible(run: () => void) {
  if (visible()) return run()
  const once = () => {
    if (!visible()) return
    document.removeEventListener("visibilitychange", once)
    run()
  }
  document.addEventListener("visibilitychange", once)
}

let started = false

export function startHeadphones() {
  if (started) return
  started = true
  // One look at a time; what comes meanwhile is looked at after it.
  let looking = false
  let again = false
  const run = async () => {
    if (looking) return void (again = true)
    looking = true
    try {
      do {
        again = false
        await look()
      } while (again)
    } catch (e) {
      devlog.warn("headphones: not looked at:", String(e))
    } finally {
      looking = false
    }
  }
  void listen("audio:output", () => void run()).catch(() => {})
  document.addEventListener("visibilitychange", () => visible() && void run())
  let on = settingsStore.get()?.enhance === true
  settingsStore.subscribe(() => {
    const now = settingsStore.get()?.enhance === true
    if (now && !on) void run()
    on = now
  })
  void run()
}
