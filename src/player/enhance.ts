// Sound enhancement (Settings → Audio): the same sums as the native engine's
// (src-tauri/src/audio/enhance.rs), for the web engine and the settings. Three
// parts, none of which invents anything: they make up for what gets lost
// between the song and the ear.
//
// - Low volume: the ear hears low and very high notes less well the quieter it
//   gets; what it loses comes back by how far the sound is turned down.
// - Headphones: every model colours the sound; its measured response is evened
//   out with up to ten filters (src/data/headphones.txt).
// - Stage: each ear hears some of the other channel's low end, as with speakers.

import type { Settings } from "../lib/types"

/** "p" (peaking), "l" (low shelf) or "h" (high shelf). */
export type FilterKind = "p" | "l" | "h"

export interface HeadphoneFilter {
  kind: FilterKind
  hz: number
  /** dB */
  gain: number
  q: number
}

export interface Headphone {
  name: string
  filters: HeadphoneFilter[]
}

/** What the engines are told. */
export interface Enhance {
  lowVolume: boolean
  stage: boolean
  filters: HeadphoneFilter[]
  /** The output the stage and the filters are for (null: any). */
  device: string | null
  /** How far (dB) notes may come up before the level is taken back (see roomDb). */
  roomDb: number
}

export const ENHANCE_OFF: Enhance = { lowVolume: false, stage: false, filters: [], device: null, roomDb: 0 }

/** The room a song has that was brought to the common level: nearly all of them come down by more. */
export const LEVEL_ROOM_DB = 4

export const MAX_FILTERS = 10
export const FILTER_MAX_DB = 12

export function validFilter(f: HeadphoneFilter): boolean {
  return (f.kind === "p" || f.kind === "l" || f.kind === "h") && f.hz >= 10 && f.hz <= 24000 && Math.abs(f.gain) <= FILTER_MAX_DB && f.q >= 0.1 && f.q <= 20
}

/** The settings as the engines take them: everything off while the switch is. */
export function enhanceOf(s: Pick<Settings, "enhance" | "enhanceLowVolume" | "headphoneStage" | "headphone" | "headphoneOutput">, roomDb = 0): Enhance {
  const on = s.enhance === true
  const filters = on ? (s.headphone?.filters ?? []).filter(validFilter).slice(0, MAX_FILTERS) : []
  const stage = on && s.headphoneStage === true
  return {
    lowVolume: on && s.enhanceLowVolume !== false,
    stage,
    filters,
    device: stage || filters.length ? (s.headphoneOutput ?? null) : null,
    roomDb: on ? roomDb : 0,
  }
}

// ── filters ──────────────────────────────────────────────────────────────

/** One filter's gain (dB) at frequency f: the Audio EQ Cookbook's, the shelves with the slope Web Audio gives them (S = 1). */
export function filterDb({ kind, hz, gain, q }: HeadphoneFilter, f: number, rate = 48000): number {
  // A frequency the output cannot carry: nothing to correct there.
  if (hz >= rate * 0.49) return 0
  const A = Math.pow(10, gain / 40)
  const w0 = (2 * Math.PI * hz) / rate
  let b: number[]
  let a: number[]
  if (kind === "p") {
    const alpha = Math.sin(w0) / (2 * q)
    b = [1 + alpha * A, -2 * Math.cos(w0), 1 - alpha * A]
    a = [1 + alpha / A, -2 * Math.cos(w0), 1 - alpha / A]
  } else {
    const s = Math.sqrt(A) * Math.sin(w0) * Math.SQRT2
    const c = kind === "l" ? Math.cos(w0) : -Math.cos(w0)
    const odd = kind === "l" ? 1 : -1
    b = [A * (A + 1 - (A - 1) * c + s), odd * 2 * A * (A - 1 - (A + 1) * c), A * (A + 1 - (A - 1) * c - s)]
    a = [A + 1 + (A - 1) * c + s, odd * -2 * (A - 1 + (A + 1) * c), A + 1 + (A - 1) * c - s]
  }
  const w = (2 * Math.PI * f) / rate
  const re = (k: number[]) => k[0] + k[1] * Math.cos(w) + k[2] * Math.cos(2 * w)
  const im = (k: number[]) => k[1] * Math.sin(w) + k[2] * Math.sin(2 * w)
  return 20 * Math.log10(Math.hypot(re(b), im(b)) / Math.hypot(re(a), im(a)))
}

/** Where a response is looked at: 20 Hz – 20 kHz in 1/40 decades. */
const GRID = 121

/** The filters' response (dB) over the grid. */
export function responseDb(filters: readonly HeadphoneFilter[], rate = 48000): number[] {
  return Array.from({ length: GRID }, (_, i) => {
    const f = 20 * Math.pow(1000, i / (GRID - 1))
    return f >= rate * 0.49 ? 0 : filters.reduce((sum, x) => sum + filterDb(x, f, rate), 0)
  })
}

/** What takes back the response's highest point (dB, never above 0), so that filters never add level. */
export function preDb(response: readonly number[]): number {
  return -Math.max(0, ...response) || 0
}

// ── low volume ───────────────────────────────────────────────────────────

const LOUD_FROM_DB = 10
const LOUD_RANGE_DB = 28
const LOUD_SHARE = 0.6
/** Three shelves whose sum follows the equal-loudness contours (ISO 226:2003): kind, frequency, dB per dB turned down. */
const LOUD_SHELVES: readonly [FilterKind, number, number][] = [
  ["l", 80, 0.22],
  ["l", 320, 0.236],
  ["h", 11000, 0.214],
]

/** The app's volume (the slider, 0–1, squared on the way out) as dB turned down. */
export function sliderDb(volume: number): number {
  return volume > 0.001 ? -40 * Math.log10(Math.min(1, volume)) || 0 : 120
}

/** The shelves with the sound turned down by `downDb`. */
export function loudShelves(downDb: number): HeadphoneFilter[] {
  const d = Number.isFinite(downDb) ? Math.max(0, Math.min(LOUD_RANGE_DB, downDb - LOUD_FROM_DB)) : 0
  return LOUD_SHELVES.map(([kind, hz, perDb]) => ({ kind, hz, gain: perDb * LOUD_SHARE * d, q: Math.SQRT1_2 }))
}

/**
 * The level (dB) for the shelves and a headphone's response together, after
 * the response's own (preDb). The app's volume comes after them: what it takes
 * off is room for what they add, as `roomDb` is. Only the rest is taken back,
 * so this gives back (above 0) what preDb took without need.
 */
export function loudPreDb(shelves: readonly HeadphoneFilter[], headphone: readonly number[], ownDb: number, rate = 48000, roomDb = 0): number {
  const peak = Math.max(0, ...responseDb(shelves, rate).map((v, i) => v + (headphone[i] ?? 0)))
  return -preDb(headphone) - Math.max(0, peak - ownDb - roomDb) || 0
}

// ── stage ────────────────────────────────────────────────────────────────

/** The difference between the channels is turned down to `side` below `hz`. */
export const STAGE = { side: 0.43, hz: 700 }

/** The one-pole low-pass's step at a rate. */
export function stageStep(rate: number): number {
  return 1 - Math.exp((-2 * Math.PI * STAGE.hz) / rate)
}
