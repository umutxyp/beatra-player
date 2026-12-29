/**
 * The arithmetic of the audio engine (src/player/engine.ts), kept free of the
 * DOM and Web Audio so it can be tested on its own (tests/audio.test.ts).
 */

export const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]

export const EQ_PRESETS: Record<string, number[]> = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  treble: [0, 0, 0, 0, 0, 0, 2, 4, 5, 6],
  vocal: [-2, -2, -1, 1, 3, 4, 3, 1, 0, -1],
  electronic: [5, 4, 1, 0, -2, 1, 0, 1, 4, 5],
  acoustic: [4, 3, 2, 1, 1, 1, 2, 3, 3, 2],
}

/** Each band's range, in dB (the sliders', the engine's and Rust's). */
export const EQ_MAX_DB = 12

/**
 * The preset the equalizer shows as chosen: its name, or "custom" for bands
 * set by hand (or a name this version does not know). Own keys only: "toString"
 * is not a preset.
 */
export function eqPresetShown(preset: string): string {
  return Object.prototype.hasOwnProperty.call(EQ_PRESETS, preset) ? preset : "custom"
}

/** Every band at 0 dB: the equalizer passes the sound unchanged. */
export function eqFlat(bands: readonly number[]): boolean {
  return bands.every((v) => !v)
}

/** The bands with band `i` set to `v`, kept within ±12 dB in half-decibel steps. */
export function eqWithBand(bands: readonly number[], i: number, v: number): number[] {
  const next = EQ_FREQUENCIES.map((_, k) => bands[k] ?? 0)
  const value = Number.isFinite(v) ? Math.round(Math.max(-EQ_MAX_DB, Math.min(EQ_MAX_DB, v)) * 2) / 2 : 0
  if (i >= 0 && i < next.length) next[i] = value || 0
  return next
}

/** A band's frequency as its slider is labelled: 32 … 500, then 1k … 16k. */
export function eqBandLabel(f: number): string {
  return f >= 1000 ? `${f / 1000}k` : String(f)
}

/** dB → linear gain. */
export const db = (v: number) => Math.pow(10, v / 20)

/** Loudness correction is kept within these bounds (dB). */
export const NORMALIZE_MIN_DB = -15
export const NORMALIZE_MAX_DB = 6

/** Gain (dB) that brings a song to the common level, from its loudness relative to it. */
export function normalizeGainDb(loudnessDb: number | null | undefined): number {
  if (loudnessDb == null || !Number.isFinite(loudnessDb)) return 0
  return Math.max(NORMALIZE_MIN_DB, Math.min(NORMALIZE_MAX_DB, -loudnessDb))
}

/** Equal-power crossfade curves: the sum of both songs' power stays constant. */
export function fadeCurve(direction: "in" | "out", from: number, to: number, points = 64): Float32Array {
  const curve = new Float32Array(points)
  for (let i = 0; i < points; i++) {
    const x = i / (points - 1)
    const shape = direction === "in" ? Math.sin((x * Math.PI) / 2) : Math.cos((x * Math.PI) / 2)
    curve[i] = direction === "in" ? from + (to - from) * shape : to + (from - to) * shape
  }
  return curve
}

/** One octave between bands: Q = √2, a filter about an octave wide. */
export const EQ_Q = Math.SQRT2

// ── EQ response ──────────────────────────────────────────────────────────
// Ten peaking filters in a row, with the formula Web Audio uses for
// BiquadFilterNode (the Audio EQ Cookbook). The native engine
// (src-tauri/src/audio/dsp.rs) does the same sums.

/** The filters behind the sliders (eqDesign) stay within this (dB). */
const EQ_FILTER_MAX_DB = 24
const EQ_DESIGN_ROUNDS = 24

/** One peaking filter's gain (linear) at frequency f. */
function peakingMagnitude(f0: number, gainDb: number, f: number, rate: number): number {
  const A = Math.pow(10, gainDb / 40)
  // As Web Audio: a frequency the rate cannot carry is held at half the rate.
  const w0 = (2 * Math.PI * Math.min(f0, rate / 2)) / rate
  const alpha = Math.sin(w0) / (2 * EQ_Q)
  const b = [1 + alpha * A, -2 * Math.cos(w0), 1 - alpha * A]
  const a = [1 + alpha / A, -2 * Math.cos(w0), 1 - alpha / A]
  const w = (2 * Math.PI * f) / rate
  const re = (k: number[]) => k[0] + k[1] * Math.cos(w) + k[2] * Math.cos(2 * w)
  const im = (k: number[]) => k[1] * Math.sin(w) + k[2] * Math.sin(2 * w)
  return Math.hypot(re(b), im(b)) / Math.hypot(re(a), im(a))
}

/** Response in dB at frequency f of the ten filters at these gains. */
export function chainDb(gains: readonly number[], f: number, rate = 48000): number {
  let m = 1
  EQ_FREQUENCIES.forEach((f0, i) => {
    if (gains[i]) m *= peakingMagnitude(f0, gains[i], f, rate)
  })
  return 20 * Math.log10(m)
}

/**
 * The gains the ten filters need so that the whole equalizer is at each
 * slider's own value at that slider's frequency. Neighbouring filters overlap,
 * so a filter simply set to its slider's value would leave the sum off by
 * several dB; here what the neighbours add is taken into account, round by
 * round, until it fits.
 */
export function eqDesign(bands: readonly number[], rate = 48000): number[] {
  const want = EQ_FREQUENCIES.map((_, i) => (Number.isFinite(bands[i]) ? Math.max(-EQ_MAX_DB, Math.min(EQ_MAX_DB, bands[i])) : 0))
  let gains = want.slice()
  if (eqFlat(want)) return gains
  for (let n = 0; n < EQ_DESIGN_ROUNDS; n++) {
    // A band the output's rate cannot carry does nothing: nothing to fit.
    const off = EQ_FREQUENCIES.map((f, i) => (f >= rate * 0.49 ? 0 : want[i] - chainDb(gains, f, rate)))
    gains = gains.map((g, i) => Math.max(-EQ_FILTER_MAX_DB, Math.min(EQ_FILTER_MAX_DB, g + 0.8 * off[i])))
  }
  return gains
}

/** The highest point of the filters' response over 20 Hz – 20 kHz, in dB (never below 0). */
export function eqPeakDb(gains: readonly number[], rate = 48000): number {
  let max = 0
  for (let i = 0; i <= 400; i++) {
    const f = 20 * Math.pow(1000, i / 400)
    if (f < rate * 0.49) max = Math.max(max, chainDb(gains, f, rate))
  }
  return max
}

/** The preamp (dB) for the filters' gains: minus the highest point of their response, so the EQ never adds level. */
export function eqPreampDb(gains: readonly number[], rate = 48000): number {
  return -eqPeakDb(gains, rate) || 0
}

// ── limiter ──────────────────────────────────────────────────────────────
// The safety limiter at the end of the chain (a DynamicsCompressorNode).

export const LIMITER = { thresholdDb: -1, ratio: 20, kneeDb: 0, attackSec: 0.003, releaseSec: 0.25 }

/**
 * The gain Web Audio's compressor adds by itself ("makeup gain", Web Audio
 * spec: 0.6 × minus the curve's gain at 0 dBFS). Taking it back after the
 * limiter keeps music below the threshold exactly as loud as it was.
 */
export function limiterMakeupDb(l = LIMITER): number {
  const atFullScale = l.thresholdDb + (0 - l.thresholdDb) / l.ratio
  return 0.6 * -atFullScale
}
