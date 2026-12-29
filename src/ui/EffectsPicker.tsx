import { useId, useRef } from "react"
import { useStore } from "../lib/store"
import { formatPercent, formatSpeed, useT } from "../lib/i18n"
import { settingsStore, updateSettings } from "../lib/app"
import { planStore, showPremium } from "../lib/plan"
import { radioStep } from "../lib/select-core"
import { FX_DEFAULT_AMOUNT, FX_MODES, SPEED_MODES, SPEED_PRESETS, SPEED_STEP, cleanSpeed, isFxMode, speedFor, speedMode, type FxMode, type SpeedMode } from "../player/dsp-fx"
import { Fx8d, FxDoor, FxHall, FxKaraoke, FxOff, FxRadio, FxWide, SpeedFast, SpeedNightcore, SpeedNormal, SpeedSlowed, SpeedSlowmo } from "./fx-icons"
import { Lock } from "./icons"
import "../styles/effects.css"

type Icon = (p: { size?: number }) => React.ReactNode

const ICONS: Record<FxMode, Icon> = {
  off: FxOff,
  "8d": Fx8d,
  hall: FxHall,
  wide: FxWide,
  karaoke: FxKaraoke,
  lofi: FxRadio,
  nextroom: FxDoor,
}

const SPEED_ICONS: Record<SpeedMode, Icon> = {
  normal: SpeedNormal,
  slowed: SpeedSlowed,
  slowmo: SpeedSlowmo,
  fast: SpeedFast,
  nightcore: SpeedNightcore,
}

/**
 * The sound effects (8D audio, concert hall…) and the playback speed (slowed,
 * nightcore…): a tile for each and one for neither, and a slider for the
 * chosen one. The two are apart: any effect plays at any speed. The player
 * bar's quick panel (`compact`) and Settings → Audio show the same picker; it
 * changes only the settings (fxMode, fxAmount, playSpeed, keepPitch), and
 * player.ts hands them to the engine.
 *
 * Without effects in the plan the tiles stay visible, each with a lock:
 * choosing one changes nothing and points at the note (and Premium). A choice
 * saved before then is not playing (player.ts plays "off", at the song's own
 * speed), so Off shows as the chosen one and the saved tile only carries a
 * faint ring.
 */
export function EffectsPicker({ compact, onPremium }: { compact?: boolean; onPremium?: () => void }) {
  const t = useT()
  const saved = useStore(settingsStore, (s): FxMode => (isFxMode(s?.fxMode) ? s.fxMode : "off"))
  const amount = useStore(settingsStore, (s) => (typeof s?.fxAmount === "number" ? s.fxAmount : FX_DEFAULT_AMOUNT))
  const speed = useStore(settingsStore, (s) => cleanSpeed(s?.playSpeed))
  const savedSpeed = useStore(settingsStore, (s): SpeedMode => speedMode(cleanSpeed(s?.playSpeed), s?.keepPitch !== false))
  const allowed = useStore(planStore, (p) => p.limits.effects)
  const offer = useStore(planStore, (p) => showPremium(p))
  const playing: FxMode = allowed ? saved : "off"
  const playingSpeed: SpeedMode = allowed ? savedSpeed : "normal"
  const id = useId()
  const note = useRef<HTMLDivElement>(null)

  // A locked tile chosen: the note says why (a small shake; a glow only, with reduced motion).
  const nudge = () => {
    const el = note.current
    if (!el || typeof el.animate !== "function") return
    el.scrollIntoView({ block: "nearest" })
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches
    el.animate(
      still
        ? [{ boxShadow: "inset 0 0 0 1px rgba(245, 196, 81, 0.9)" }, { boxShadow: "inset 0 0 0 0.5px rgba(245, 196, 81, 0.25)" }]
        : [{ transform: "translateX(0)" }, { transform: "translateX(-4px)" }, { transform: "translateX(4px)" }, { transform: "translateX(-2px)" }, { transform: "translateX(0)" }],
      { duration: still ? 600 : 320, easing: "ease-out" },
    )
  }

  const setAmount = (v: number) => {
    if (!Number.isFinite(v)) return
    const n = Math.max(0, Math.min(100, Math.round(v)))
    if (n === settingsStore.get()?.fxAmount) return
    // Saved once the slider rests; the sound follows at once (as the equalizer's bands).
    void updateSettings({ fxAmount: n }, { debounce: 300 })
  }
  const setSpeedMode = (m: SpeedMode) => {
    if (m === savedSpeed) return
    void updateSettings({ playSpeed: speedFor(m, speed), keepPitch: SPEED_PRESETS[m].keepPitch })
  }
  const setSpeed = (v: number) => {
    const n = cleanSpeed(v)
    if (n === settingsStore.get()?.playSpeed) return
    void updateSettings({ playSpeed: n }, { debounce: 300 })
  }
  const range = SPEED_PRESETS[playingSpeed]

  const shared = { compact, allowed, noteId: `${id}-note`, onLocked: nudge }
  return (
    <div className={`fx-picker ${compact ? "compact" : ""}`}>
      <Tiles {...shared} label={t.effects} modes={FX_MODES} none="off" icons={ICONS} names={t.fxModes} hints={t.fxHints} saved={saved} playing={playing} onChoose={(m) => void updateSettings({ fxMode: m })} />
      {playing !== "off" && (
        <Amount label={t.fxIntensity} min={0} max={100} step={1} value={amount} text={formatPercent(amount)} onChange={setAmount} />
      )}
      <div className="fx-head">{t.playSpeed}</div>
      <Tiles {...shared} label={t.playSpeed} modes={SPEED_MODES} none="normal" icons={SPEED_ICONS} names={t.speedModes} hints={t.speedHints} saved={savedSpeed} playing={playingSpeed} onChoose={setSpeedMode} />
      {playingSpeed !== "normal" && (
        <Amount label={t.playSpeed} min={range.min} max={range.max} step={SPEED_STEP} value={speed} text={formatSpeed(speed)} onChange={setSpeed} />
      )}
      {!allowed && (
        <div className="fx-note" ref={note}>
          <Lock size={12} />
          <span id={`${id}-note`}>{t.fxPremium}</span>
          {offer && onPremium && (
            <button type="button" className="premium-lock" onClick={onPremium}>
              {t.premiumBadge}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

interface TilesProps<M extends string> {
  label: string
  modes: readonly M[]
  /** The one that changes nothing: never locked. */
  none: M
  icons: Record<M, Icon>
  names: Record<M, string>
  hints: Record<M, string>
  /** The choice in the settings, and what plays (the same, unless the plan locks it). */
  saved: M
  playing: M
  allowed: boolean
  compact?: boolean
  /** The note that says why the locked ones are. */
  noteId: string
  onChoose: (m: M) => void
  onLocked: () => void
}

/** One choice among tiles (WAI-ARIA radio group): the arrows move it, Tab leaves. */
function Tiles<M extends string>({ label, modes, none, icons, names, hints, saved, playing, allowed, compact, noteId, onChoose, onLocked }: TilesProps<M>) {
  const id = useId()
  const group = useRef<HTMLDivElement>(null)
  const locked = (m: M) => !allowed && m !== none
  const choose = (m: M) => {
    if (locked(m)) onLocked()
    // Chosen again: nothing to change. (Locked, "none" already plays: the choice kept stays.)
    else if (m !== playing) onChoose(m)
  }

  // Over a locked tile the focus moves on without choosing it.
  const onKey = (e: React.KeyboardEvent) => {
    const tiles = [...(group.current?.querySelectorAll<HTMLButtonElement>("[role=radio]") ?? [])]
    const at = tiles.indexOf(document.activeElement as HTMLButtonElement)
    const next = radioStep(e.key, at, tiles.length, getComputedStyle(e.currentTarget).direction === "rtl")
    if (next == null) return
    e.preventDefault()
    tiles[next].focus()
    if (!locked(modes[next])) choose(modes[next])
  }

  return (
    <div className={`fx-tiles n${modes.length - 1}`} role="radiogroup" aria-label={label} ref={group} onKeyDown={onKey}>
      {modes.map((m) => {
        const Picture: Icon = icons[m]
        const checked = m === playing
        const lock = locked(m)
        return (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-disabled={lock || undefined}
            aria-labelledby={`${id}-${m}-n`}
            aria-describedby={`${id}-${m}-d${lock ? ` ${noteId}` : ""}`}
            tabIndex={checked ? 0 : -1}
            className={`fx-tile ${m === none ? "none" : ""} ${checked ? "on" : ""} ${lock ? "locked" : ""} ${lock && m === saved ? "saved" : ""}`}
            data-mode={m}
            title={compact ? hints[m] : undefined}
            onClick={() => choose(m)}
          >
            <span className="fx-ico" aria-hidden="true">
              <Picture size={compact ? 22 : 26} />
              {lock && (
                <span className="fx-lock">
                  <Lock size={10} strokeWidth={2.25} />
                </span>
              )}
            </span>
            <span className="fx-txt">
              <span className="fx-name" id={`${id}-${m}-n`}>
                {names[m]}
              </span>
              <span className="fx-desc" id={`${id}-${m}-d`}>
                {hints[m]}
              </span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

/** The chosen tile's slider: how strong the effect is, how fast the song plays. */
function Amount({ label, min, max, step, value, text, onChange }: { label: string; min: number; max: number; step: number; value: number; text: string; onChange: (v: number) => void }) {
  const id = useId()
  return (
    <div className="fx-amount">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="range"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-valuetext={text}
        style={{ "--pct": `${((value - min) / (max - min)) * 100}%` } as React.CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="fx-amount-value" aria-hidden="true">
        {text}
      </span>
    </div>
  )
}
