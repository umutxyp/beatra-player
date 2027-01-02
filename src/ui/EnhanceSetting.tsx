import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useStore } from "../lib/store"
import { fill, langStore, useT } from "../lib/i18n"
import { ipc, type AudioDevices } from "../lib/ipc"
import { openLink, settingsStore, settingsTargetStore, updateSettings } from "../lib/app"
import { loadModels } from "../lib/headphones"
import { chooseHeadphone, findModels, readHeadphone, remember, removeHeadphone, type HeadphoneModel } from "../lib/headphones-core"
import { Dialog } from "./Dialog"
import { Select } from "./Select"
import { Switch } from "./common"
import { Check, Headphones, Search } from "./icons"

/** Where the measurements and the corrections come from. */
const AUTOEQ = "https://github.com/jaakkopasanen/AutoEq"
/** On Linux the sound server stands in between: which headphones play is not known. */
const recognises = typeof document !== "undefined" && document.documentElement.dataset.platform !== "linux"
/** The output playing now is looked at this often while the page shows it. */
const LOOK_MS = 3000

/**
 * Settings → Audio → Sound enhancement (src/player/enhance.ts): one switch,
 * and under it its parts. The two for headphones play on one output only, the
 * one in use when the first of them was switched on, so the correction never
 * bends the speakers; the listener can choose another. Headphones that say
 * their model set themselves up (src/lib/headphones.ts).
 */
export function EnhanceSetting() {
  const t = useT()
  const e = t.enhance
  const s = useStore(settingsStore)
  const [choosing, setChoosing] = useState(false)
  // Asked which headphones these are (src/lib/headphones.ts): the list, at once.
  const target = useStore(settingsTargetStore)
  useEffect(() => {
    if (target === "headphones") setChoosing(true)
  }, [target])
  const headphones = !!s && (!!s.headphone || s.headphoneStage === true)
  if (!s) return null

  // The first of the two for headphones: tied to the output the music comes out of now.
  const setStage = async (on: boolean) => {
    const before = settingsStore.get()
    if (before?.headphone || before?.headphoneStage) return void updateSettings({ headphoneStage: on })
    const now = await ipc.audioStatus().catch(() => null)
    void updateSettings({ headphoneStage: on, headphoneOutput: now?.deviceId ?? null })
  }
  const choose = async (m: HeadphoneModel) => {
    const now = await ipc.audioOutputInfo().catch(() => null)
    const before = settingsStore.get()
    if (before) void updateSettings(chooseHeadphone(before, now, readHeadphone(m)))
  }
  const remove = async () => {
    const now = await ipc.audioStatus().catch(() => null)
    const before = settingsStore.get()
    if (before) void updateSettings(removeHeadphone(before, now?.deviceId ?? null))
  }

  return (
    <>
      <div className="setting" id="settings-enhance" data-find={[e.low, e.model, e.stage].join("\n")}>
        <div className="s-text">
          <div>{e.title}</div>
          <div className="s-hint">{e.hint}</div>
        </div>
        <Switch label={e.title} on={s.enhance === true} onChange={(v) => void updateSettings({ enhance: v })} />
      </div>
      {s.enhance && (
        <div className="eq-block enhance-block" data-part>
          <div className="setting">
            <div className="s-text">
              <div>{e.low}</div>
              <div className="s-hint">{e.lowHint}</div>
            </div>
            <Switch label={e.low} on={s.enhanceLowVolume !== false} onChange={(v) => void updateSettings({ enhanceLowVolume: v })} />
          </div>
          <div className="setting" id="settings-headphones">
            <div className="s-text">
              <div>{e.model}</div>
              {s.headphone ? (
                <div className="enhance-model">
                  <Headphones size={14} />
                  <bdi>{s.headphone.name}</bdi>
                </div>
              ) : (
                <div className="s-hint">
                  {e.modelHint} {recognises && e.modelAuto}
                </div>
              )}
            </div>
            <div className="enhance-actions">
              {s.headphone && (
                <button type="button" className="btn" onClick={() => void remove()}>
                  {e.remove}
                </button>
              )}
              <button type="button" className="btn" aria-haspopup="dialog" onClick={() => setChoosing(true)}>
                {s.headphone ? e.change : e.choose}
              </button>
            </div>
          </div>
          <div className="setting">
            <div className="s-text">
              <div>{e.stage}</div>
              <div className="s-hint">{e.stageHint}</div>
            </div>
            <Switch label={e.stage} on={s.headphoneStage === true} onChange={(v) => void setStage(v)} />
          </div>
          {headphones && <OutputRow output={s.headphoneOutput ?? null} />}
        </div>
      )}
      {/* Over the settings' window, not inside it. */}
      {createPortal(
        <HeadphoneDialog open={choosing} chosen={s.headphone?.name ?? null} onClose={() => setChoosing(false)} onChoose={(m) => void choose(m)} />,
        document.querySelector(".shell") ?? document.body,
      )}
    </>
  )
}

/** The output the headphones' parts are for, and whether they play now. */
function OutputRow({ output }: { output: string | null }) {
  const t = useT()
  const e = t.enhance
  const id = useId()
  const [list, setList] = useState<AudioDevices | null>(null)
  const [now, setNow] = useState<{ id: string; name: string } | null>(null)

  const load = useCallback(() => ipc.audioDevices().then(setList, () => {}), [])
  useEffect(() => {
    let gone = false
    const look = () => {
      if (document.visibilityState !== "visible") return
      void ipc.audioStatus().then(
        (a) => !gone && setNow(a?.deviceId && a.device ? { id: a.deviceId, name: a.device } : null),
        () => {},
      )
    }
    void load()
    look()
    const timer = window.setInterval(look, LOOK_MS)
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [load])

  const known = output === null || !!list?.devices.some((d) => d.id === output)
  const paused = output !== null && now !== null && now.id !== output
  return (
    <div className="setting">
      <div className="s-text">
        <div id={id}>{e.output}</div>
        <div className={`s-hint${paused ? " s-warn" : ""}`} aria-live="polite">
          {paused ? fill(e.paused, { name: now.name }) : e.outputHint}
        </div>
      </div>
      <Select
        labelledBy={id}
        value={output ?? ""}
        disabled={!list}
        options={
          !list
            ? [{ value: output ?? "", label: t.loading }]
            : [
                { value: "", label: e.anyOutput },
                ...list.devices.map((d) => ({ value: d.id, label: d.name })),
                ...(known || output === null ? [] : [{ value: output, label: t.outputDeviceDisconnected }]),
              ]
        }
        onChange={(v) => {
          const s = settingsStore.get()
          void updateSettings({ headphoneOutput: v || null, ...(v && s && { headphonesKnown: remember(s.headphonesKnown, v, s.headphone) }) })
        }}
        onOpen={() => void load()}
      />
    </div>
  )
}

function HeadphoneDialog({ open, chosen, onClose, onChoose }: { open: boolean; chosen: string | null; onClose: () => void; onChoose: (m: HeadphoneModel) => void }) {
  const t = useT()
  const e = t.enhance
  const lang = useStore(langStore)
  const [query, setQuery] = useState("")
  const [all, setAll] = useState<HeadphoneModel[] | null>(null)
  const [failed, setFailed] = useState(false)
  const results = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    setQuery("")
    setFailed(false)
    let gone = false
    loadModels().then(
      (m) => !gone && setAll(m),
      () => !gone && setFailed(true),
    )
    return () => {
      gone = true
    }
  }, [open])

  const found = useMemo(() => (all ? findModels(all, query) : []), [all, query])
  // Rounded down: "more than 5,500 models" stays true as the list changes.
  const count = all ? new Intl.NumberFormat(lang).format(Math.floor(all.length / 500) * 500) : ""

  // From the field down into the list and back, as in a menu.
  const onKey = (ev: React.KeyboardEvent) => {
    if (ev.nativeEvent.isComposing) return
    const rows = [...(results.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
    const at = rows.indexOf(document.activeElement as HTMLButtonElement)
    const next = ev.key === "ArrowDown" ? at + 1 : ev.key === "ArrowUp" ? at - 1 : ev.key === "Enter" && at < 0 ? 0 : null
    if (next == null || !rows.length) return
    ev.preventDefault()
    if (next < 0) results.current?.parentElement?.querySelector("input")?.focus()
    else rows[Math.min(next, rows.length - 1)].focus()
  }

  return (
    <Dialog open={open} title={e.searchTitle} onClose={onClose} className="headphones-dialog">
      <div className="headphones" onKeyDown={onKey}>
        <label className="filter-field wide">
          <Search size={14} />
          <input value={query} maxLength={80} spellCheck={false} autoComplete="off" placeholder={e.searchPlaceholder} aria-label={e.searchTitle} onChange={(ev) => setQuery(ev.target.value)} />
        </label>
        <div className="headphones-results" ref={results} aria-live="polite">
          {failed ? (
            <div className="headphones-note">{t.somethingWrong}</div>
          ) : !all ? (
            <div className="headphones-note">
              <span className="spinner small" /> {t.loading}
            </div>
          ) : !query.trim() ? (
            <div className="headphones-note">{fill(e.searchHint, { count })}</div>
          ) : !found.length ? (
            <div className="headphones-note">{t.noResults}</div>
          ) : (
            found.map((m) => (
              <button
                key={m.name}
                type="button"
                className="headphones-row"
                aria-pressed={m.name === chosen}
                onClick={() => {
                  onChoose(m)
                  onClose()
                }}
              >
                <bdi>{m.name}</bdi>
                {m.name === chosen && <Check size={14} />}
              </button>
            ))
          )}
        </div>
      </div>
      <div className="dialog-actions headphones-foot">
        <button type="button" className="link-btn" onClick={() => void openLink(AUTOEQ)}>
          {e.credit}
        </button>
        <button type="button" className="btn" onClick={onClose}>
          {t.cancel}
        </button>
      </div>
    </Dialog>
  )
}
