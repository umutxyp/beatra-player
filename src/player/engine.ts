/**
 * Audio output: two <audio> decks (for crossfades) feeding one Web Audio graph.
 *
 *   deck A ─┐
 *           ├─ mix ─ [enhancement] ─ EQ preamp ─ 10-band EQ ─ [effect] ─ master (volume) ─ limiter ─ trim ─ speakers
 *   deck B ─┘
 *
 * Each deck has its own gain, which carries both the crossfade and the
 * per-song loudness correction. The EQ preamp takes back the largest boost so
 * a raised band doesn't clip, and the limiter catches the rest (a song
 * normalized upwards, overlapping songs in a crossfade, an effect's reverb).
 * Below about -1 dBFS it does nothing. The browser decodes; nothing is
 * re-encoded on the way.
 *
 * The sound effect (setFx: 8D, hall, wide, karaoke, lo-fi, next room; the
 * numbers in dsp-fx.ts) is a small graph of the browser's own nodes, built
 * when one is chosen: with none, the last EQ band feeds master directly and
 * nothing else is in the graph. A new effect fades in while the old one fades
 * out, and the old one's nodes are taken apart once it is silent. The sound
 * enhancement (setEnhance; the numbers in enhance.ts) comes and goes the same way.
 */

import { EQ_FREQUENCIES, EQ_PRESETS, EQ_Q, LIMITER, db, eqDesign, eqPreampDb, fadeCurve, limiterMakeupDb } from "./dsp"
import { cleanSpeed, BUTTERWORTH_Q_DB, FREEVERB_PRESETS, FX_DEFAULT_AMOUNT, freeverbImpulse, fxFraction, fxParams, isFxMode, panGainCurve, softClipCurve } from "./dsp-fx"
import type { FreeverbPresetName, FxMode, FxParams } from "./dsp-fx"
import { ENHANCE_OFF, STAGE, loudPreDb, loudShelves, preDb, responseDb, sliderDb, stageStep, type Enhance, type HeadphoneFilter } from "./enhance"
import { devlog, originOf } from "../lib/devlog"
import type { Bands } from "../lib/beat-core"
import type { CaptureMessage, EngineEvent, LoadOptions, PlaybackEngine } from "./output"

export { EQ_FREQUENCIES, EQ_PRESETS, normalizeGainDb, NORMALIZE_MAX_DB, NORMALIZE_MIN_DB } from "./dsp"

interface Deck {
  el: HTMLAudioElement
  gain: GainNode | null
  source: MediaElementAudioSourceNode | null
  /** The song's real length (from YouTube), 0 when not known. */
  length: number
  /** Ended by the engine at the real length (see makeDeck). */
  ended: boolean
  /** The next "pause" is the engine's own, not the listener's. */
  quietPause: boolean
}

type Listener = (type: EngineEvent) => void
export type { EngineEvent } from "./output"

/** A sound effect's nodes, between the last EQ band and master (see setFx). */
interface FxGraph {
  mode: FxMode
  /** What the last EQ band feeds. */
  input: GainNode
  /** The effect's level: ramped up and down when switching, so nothing clicks. */
  out: GainNode
  /** Every node of it (input and out included), to take it apart. */
  nodes: AudioNode[]
  /** 8D's slow oscillators, stopped with the rest. */
  oscs: OscillatorNode[]
  /** Moves its parameters to a new amount, smoothly. */
  update: (p: FxParams, now: number) => void
}

/** The sound enhancement's nodes, between mix and preamp (see setEnhance). */
interface EnhanceGraph extends FxGraph {
  /** What it was built for. */
  key: string
  /** The low-volume part (no shelves: off) and the level for it and the headphone's response, which follow the volume. */
  loud: { pre: GainNode; shelves: BiquadFilterNode[]; response: number[] } | null
}

/** Switching effects: each side's fade (s), at least the 40 ms that hide a click. */
const FX_FADE_SEC = 0.06
/** Parameter changes glide with this time constant (s). */
const FX_TAU = 0.05
/** The low-volume part glides with this time constant (s). */
const LOUD_TAU = 0.1
/** The old effect is taken apart this long after it starts fading out (ms). */
const FX_RETIRE_MS = 200

export class AudioEngine implements PlaybackEngine {
  private ctx: AudioContext | null = null
  private decks: [Deck, Deck]
  private active = 0
  private eq: BiquadFilterNode[] = []
  private master: GainNode | null = null
  private preamp: GainNode | null = null
  private limiter: DynamicsCompressorNode | null = null
  /** Both decks meet here, before the EQ — what the analysis listens to. */
  private mix: GainNode | null = null
  /** The tap collecting music for the analysis, only while it listens (see startCapture). */
  private tap: { node: ScriptProcessorNode; mute: GainNode } | null = null
  private captureListener: ((msg: CaptureMessage) => void) | null = null
  private listeners = new Set<Listener>()
  private volume = 1
  private eqBands = EQ_PRESETS.flat
  private eqEnabled = false
  /** The loudness correction for what's on the active deck (linear). */
  private trackGain = 1
  private fadeTimer: number | null = null
  /** After a while paused the AudioContext is suspended: it stops pulling silence through the graph. */
  private sleepTimer: number | null = null
  /** Counts loads, so a hush that is still on its way leaves a newer song alone. */
  private loads = 0
  /** How fast the songs play, and whether they keep their pitch. */
  private speed = 1
  private keepPitch = true
  private fxMode: FxMode = "off"
  private fxAmount = FX_DEFAULT_AMOUNT
  /** The effect in the graph now; null: the last EQ band feeds master directly. */
  private fx: FxGraph | null = null
  private enhance: Enhance = ENHANCE_OFF
  /** The sound enhancement in the graph now, between mix and preamp; null: mix feeds the preamp directly. */
  private enhanced: EnhanceGraph | null = null
  /** The reverbs' impulse responses, per sample rate and preset (computing one takes a moment). */
  private impulses = new Map<string, AudioBuffer>()

  constructor() {
    this.decks = [this.makeDeck(0), this.makeDeck(1)]
  }

  private makeDeck(i: number): Deck {
    const el = new Audio()
    el.preload = "auto"
    // The media:// handler answers with CORS headers; without this the Web Audio
    // graph would be fed silence for a cross-origin source.
    el.crossOrigin = "anonymous"
    const deck: Deck = { el, gain: null, source: null, length: 0, ended: false, quietPause: false }
    const forward = (type: EngineEvent) => () => {
      if (this.active === i) this.emit(type)
    }
    // macOS reads YouTube's AAC files as twice their length: past the real end
    // it "plays" on in silence and never ends. The real length is known, so
    // the song ends there.
    el.addEventListener("timeupdate", () => {
      if (deck.length > 0 && !deck.ended && overlong(el, deck.length) && el.currentTime >= deck.length - 0.08) {
        deck.ended = true
        deck.quietPause = !el.paused
        el.pause()
        forward("ended")()
        return
      }
      forward("time")()
    })
    // For the developer log: the clock going back on its own (no seek asked
    // for), and the player running dry while it plays.
    let lastAt = 0
    let seeking = false
    el.addEventListener("seeking", () => (seeking = true))
    el.addEventListener("seeked", () => {
      seeking = false
      lastAt = el.currentTime
    })
    el.addEventListener("emptied", () => (lastAt = 0))
    el.addEventListener("timeupdate", () => {
      const at = el.currentTime
      if (!seeking && !el.paused && at < lastAt - 0.5) devlog.warn(`audio clock went back on its own (deck ${i}): ${lastAt.toFixed(2)} s → ${at.toFixed(2)} s`)
      lastAt = at
    })
    el.addEventListener("waiting", () => {
      if (this.active === i && el.currentTime > 0.5) devlog.warn(`audio ran dry at ${el.currentTime.toFixed(1)} s (deck ${i}, ${this.bufferedAhead.toFixed(1)} s ahead)`)
    })
    el.addEventListener("ended", () => {
      if (deck.ended) return
      deck.ended = true
      forward("ended")()
    })
    el.addEventListener("error", forward("error"))
    el.addEventListener("error", () => {
      const e = el.error
      devlog.warn(`audio element error (deck ${i}${this.active === i ? ", playing" : ""}):`, e ? `${e.code}: ${e.message || "no message"}` : "unknown", "· src", originOf(el.currentSrc || el.src))
    })
    el.addEventListener("playing", forward("playing"))
    el.addEventListener("pause", () => {
      if (deck.quietPause) {
        deck.quietPause = false
        return
      }
      forward("pause")()
    })
    el.addEventListener("waiting", forward("waiting"))
    el.addEventListener("loadedmetadata", forward("loaded"))
    return deck
  }

  /** The graph is built on first play: an AudioContext may only start after a user gesture. */
  private ensureGraph() {
    if (this.sleepTimer) {
      clearTimeout(this.sleepTimer)
      this.sleepTimer = null
    }
    if (this.ctx) {
      if (this.ctx.state === "suspended") void this.ctx.resume()
      return
    }
    const ctx = new AudioContext({ latencyHint: "playback" })
    this.ctx = ctx
    this.master = ctx.createGain()
    this.master.gain.value = this.volume * this.volume
    this.eq = EQ_FREQUENCIES.map((f) => {
      const node = ctx.createBiquadFilter()
      node.type = "peaking"
      node.frequency.value = f
      node.Q.value = EQ_Q
      return node
    })
    this.mix = ctx.createGain()
    this.preamp = ctx.createGain()
    this.limiter = ctx.createDynamicsCompressor()
    this.limiter.threshold.value = LIMITER.thresholdDb
    this.limiter.knee.value = LIMITER.kneeDb
    this.limiter.ratio.value = LIMITER.ratio
    this.limiter.attack.value = LIMITER.attackSec
    this.limiter.release.value = LIMITER.releaseSec
    const trim = ctx.createGain()
    trim.gain.value = db(-limiterMakeupDb())
    this.mix.connect(this.preamp).connect(this.eq[0])
    for (let i = 0; i < this.eq.length - 1; i++) this.eq[i].connect(this.eq[i + 1])
    this.eq[this.eq.length - 1].connect(this.master)
    this.master.connect(this.limiter).connect(trim).connect(ctx.destination)
    for (const deck of this.decks) {
      deck.source = ctx.createMediaElementSource(deck.el)
      deck.gain = ctx.createGain()
      deck.gain.gain.value = 0
      deck.source.connect(deck.gain)
      deck.gain.connect(this.mix)
    }
    ctx.addEventListener("statechange", () => devlog.info("audio output:", ctx.state))
    this.decks[this.active].gain!.gain.value = this.trackGain
    this.applyEq()
    this.applyEnhance()
    this.applyFx()
  }

  /**
   * Collect `seconds` of the music now playing, labelled `id`, for tempo and
   * key analysis (src/analysis): mono, at about 11 kHz, skipping digital
   * silence. The tap is in the graph only while it listens.
   *
   * It is a ScriptProcessorNode, whose code runs on the page's thread, and not
   * an AudioWorklet: in WebKit (macOS, Linux) a context with an AudioWorklet
   * renders all of its sound on the worklet's thread instead of the system's
   * real-time audio thread, and when the computer was busy the music stuttered
   * and repeated the last moment. A late page thread only costs the analysis
   * a few samples.
   */
  startCapture(id: string, seconds: number) {
    const ctx = this.ctx
    const mix = this.mix
    if (!ctx || !mix || typeof ctx.createScriptProcessor !== "function") return false
    this.stopCapture()
    const ratio = Math.max(1, Math.round(ctx.sampleRate / 11025))
    const rate = ctx.sampleRate / ratio
    let buf: Float32Array | null = new Float32Array(Math.floor(rate * seconds))
    let pos = 0
    let acc = 0
    let n = 0
    let node: ScriptProcessorNode
    try {
      node = ctx.createScriptProcessor(4096, 2, 1)
    } catch {
      return false
    }
    const mute = ctx.createGain()
    mute.gain.value = 0
    node.onaudioprocess = (e) => {
      if (!buf) return
      const input = e.inputBuffer
      const left = input.getChannelData(0)
      const right = input.numberOfChannels > 1 ? input.getChannelData(1) : left
      let silent = true
      for (let i = 0; i < left.length; i++) {
        if (left[i] !== 0 || right[i] !== 0) {
          silent = false
          break
        }
      }
      if (silent) return
      for (let i = 0; i < left.length; i++) {
        acc += (left[i] + right[i]) * 0.5
        if (++n === ratio) {
          buf[pos++] = acc / ratio
          acc = 0
          n = 0
          if (pos >= buf.length) {
            const samples = buf
            buf = null
            this.stopCapture()
            this.captureListener?.({ id, rate, samples })
            return
          }
        }
      }
    }
    mix.connect(node)
    // A ScriptProcessorNode runs only while it is connected onwards; silent.
    node.connect(mute).connect(ctx.destination)
    this.tap = { node, mute }
    return true
  }

  stopCapture() {
    const tap = this.tap
    if (!tap) return
    this.tap = null
    tap.node.onaudioprocess = null
    try {
      this.mix?.disconnect(tap.node)
    } catch {
      // already apart
    }
    tap.node.disconnect()
    tap.mute.disconnect()
  }

  onCapture(listener: (msg: CaptureMessage) => void) {
    this.captureListener = listener
  }

  on(listener: Listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(type: EngineEvent) {
    this.listeners.forEach((l) => l(type))
  }

  private get current(): Deck {
    return this.decks[this.active]
  }

  get position() {
    return this.current.el.currentTime || 0
  }

  /** The song's length: what the file says, unless it disagrees with the real one (see makeDeck). */
  get duration() {
    const deck = this.current
    const d = deck.el.duration
    if (deck.length > 0 && (!Number.isFinite(d) || overlong(deck.el, deck.length))) return deck.length
    return Number.isFinite(d) ? d : 0
  }

  /** What the media element reported for its last error (diagnostics). */
  get errorDetail() {
    const e = this.current.el.error
    return e ? `${e.code}: ${e.message}` : "none"
  }

  get paused() {
    return this.current.el.paused
  }

  /** A song is on the deck (loaded, or loading). */
  get hasSource() {
    return this.current.el.hasAttribute("src")
  }

  private analyser: AnalyserNode | null = null
  private probe: Float32Array<ArrayBuffer> | null = null
  private bins: Uint8Array<ArrayBuffer> | null = null
  /** A tap on the mix (both decks, before volume), made the first time it is read. */
  private meterTap(): AnalyserNode | null {
    if (!this.ctx || !this.mix) return null
    if (!this.analyser) {
      this.analyser = this.ctx.createAnalyser()
      this.analyser.fftSize = 2048
      // Quicker than the default 0.8, so a kick drum shows as a kick.
      this.analyser.smoothingTimeConstant = 0.3
      this.mix.connect(this.analyser)
      this.probe = new Float32Array(this.analyser.fftSize)
      this.bins = new Uint8Array(this.analyser.frequencyBinCount)
    }
    return this.analyser
  }
  /** The mix's loudest sample just now (both decks, before volume; 0 = digital silence, -1 = no graph). */
  get level(): number {
    const tap = this.meterTap()
    if (!tap) return -1
    tap.getFloatTimeDomainData(this.probe!)
    let peak = 0
    for (const v of this.probe!) peak = Math.max(peak, Math.abs(v))
    return peak
  }
  /**
   * How strong the low end (the kick and the bass, to 150 Hz), the middle and
   * the top (from 4 kHz) are just now, 0–1 each, before volume; null with no
   * graph. What the cover's glow follows in Now Playing.
   */
  bands(): Bands | null {
    const tap = this.meterTap()
    if (!tap || !this.ctx) return null
    const bins = this.bins!
    tap.getByteFrequencyData(bins)
    const hz = this.ctx.sampleRate / tap.fftSize
    const mean = (from: number, to: number) => {
      const a = Math.max(1, Math.round(from / hz))
      const b = Math.min(bins.length - 1, Math.max(a, Math.round(to / hz)))
      let sum = 0
      for (let i = a; i <= b; i++) sum += bins[i]
      // The bytes are decibels: squared, a strike stands out as it does to the ear.
      return (sum / (b - a + 1) / 255) ** 2
    }
    return [mean(20, 150), mean(150, 4000), mean(4000, 14000)]
  }

  /** In a crossfade (the silence guard leaves those alone). */
  get fading(): boolean {
    return this.fadeTimer !== null
  }

  /** The active deck's element state (development diagnostics). */
  get debugState() {
    const el = this.current.el
    const b = el.buffered
    const bufEnd = b.length ? b.end(b.length - 1).toFixed(1) : "-"
    const g = (n: GainNode | null | undefined) => (n ? n.gain.value.toFixed(3) : "-")
    return `t=${el.currentTime.toFixed(2)} eldur=${el.duration.toFixed(1)} buf=${bufEnd}/${b.length} net=${el.networkState} ready=${el.readyState} ctx=${this.ctx?.state ?? "none"} ctxT=${this.ctx?.currentTime.toFixed(1)} act=${this.active} g0=${g(this.decks[0].gain)} g1=${g(this.decks[1].gain)} mix=${g(this.mix)} pre=${g(this.preamp)} master=${g(this.master)} fx=${this.fx?.mode ?? "off"} elvol=${el.volume} elmuted=${el.muted} rate=${el.playbackRate}`
  }

  /** Seconds of the active song that are buffered ahead of the playhead. */
  get bufferedAhead() {
    const el = this.current.el
    const t = el.currentTime
    for (let i = 0; i < el.buffered.length; i++) {
      if (el.buffered.start(i) <= t && el.buffered.end(i) >= t) return el.buffered.end(i) - t
    }
    return 0
  }

  /**
   * Start a song. With fadeSec > 0 and something already playing, it comes in
   * on the other deck while the current one fades out.
   */
  async load(url: string, opts: LoadOptions) {
    this.ensureGraph()
    const ctx = this.ctx!
    const gain = db(opts.gainDb)
    const old = this.current
    const fading = opts.fadeSec > 0 && !old.el.paused && old.el.currentTime > 0
    // The fade is told in the song's time; the graph's clock is the listener's.
    const fadeSec = opts.fadeSec / this.speed
    if (this.fadeTimer) {
      clearTimeout(this.fadeTimer)
      this.fadeTimer = null
      for (const d of this.decks) if (d !== old) this.stopDeck(d)
    }

    this.loads++
    const nextIndex = fading ? 1 - this.active : this.active
    const deck = this.decks[nextIndex]
    if (!fading) this.stopDeck(old)
    this.active = nextIndex
    this.trackGain = gain

    deck.length = opts.durationSec && Number.isFinite(opts.durationSec) && opts.durationSec > 0 ? opts.durationSec : 0
    deck.ended = false
    deck.quietPause = false
    deck.el.src = url
    this.applySpeed(deck.el)
    if (opts.startAt) deck.el.currentTime = opts.startAt
    const now = ctx.currentTime
    const g = deck.gain!.gain
    g.cancelScheduledValues(now)
    if (fading) {
      g.setValueCurveAtTime(fadeCurve("in", 0, gain), now, fadeSec)
      const og = old.gain!.gain
      const from = og.value
      og.cancelScheduledValues(now)
      og.setValueCurveAtTime(fadeCurve("out", from, 0), now, fadeSec)
      this.fadeTimer = window.setTimeout(() => {
        this.fadeTimer = null
        this.stopDeck(old)
      }, fadeSec * 1000 + 100)
    } else {
      g.setValueAtTime(gain, now)
    }
    if (opts.autoplay) await this.play()
  }

  private stopDeck(deck: Deck) {
    deck.el.pause()
    deck.el.removeAttribute("src")
    deck.el.load()
    // load() drops a pause still on its way, so nothing is left to swallow.
    deck.length = 0
    deck.ended = false
    deck.quietPause = false
    if (deck.gain && this.ctx) {
      deck.gain.gain.cancelScheduledValues(this.ctx.currentTime)
      deck.gain.gain.value = 0
    }
  }

  async play() {
    this.ensureGraph()
    const el = this.current.el
    if (!el.src) return
    // Play after the song ended at its real length: from the start, not into the silence past it.
    if (this.current.ended) {
      this.current.ended = false
      el.currentTime = 0
    }
    // A short ramp avoids the click of audio starting mid-waveform.
    const g = this.current.gain!.gain
    const now = this.ctx!.currentTime
    if (!this.fadeTimer) {
      g.cancelScheduledValues(now)
      g.setValueAtTime(0.0001, now)
      g.exponentialRampToValueAtTime(this.trackGain, now + 0.06)
    }
    await el.play()
  }

  pause() {
    for (const d of this.decks) d.el.pause()
    if (this.fadeTimer) {
      clearTimeout(this.fadeTimer)
      this.fadeTimer = null
      for (const d of this.decks) if (d !== this.current) this.stopDeck(d)
    }
    if (this.sleepTimer) clearTimeout(this.sleepTimer)
    this.sleepTimer = window.setTimeout(() => {
      this.sleepTimer = null
      if (this.ctx?.state === "running" && this.decks.every((d) => d.el.paused)) void this.ctx.suspend()
    }, 30_000)
  }

  /**
   * Another song was asked for: the one playing goes quiet at once (a short
   * ramp, then a pause without a "pause" event), not when the next one is
   * ready. A crossfade does not use this: there the song fades out under the next.
   */
  hush() {
    if (this.fadeTimer) {
      clearTimeout(this.fadeTimer)
      this.fadeTimer = null
      for (const d of this.decks) if (d !== this.current) this.stopDeck(d)
    }
    const deck = this.current
    const el = deck.el
    if (!el.hasAttribute("src") || el.paused) return
    if (deck.gain && this.ctx) {
      const g = deck.gain.gain
      const now = this.ctx.currentTime
      g.cancelScheduledValues(now)
      g.setValueAtTime(g.value, now)
      g.linearRampToValueAtTime(0, now + 0.12)
    }
    const loads = this.loads
    window.setTimeout(() => {
      if (this.loads !== loads || this.current !== deck || el.paused) return
      deck.quietPause = true
      el.pause()
    }, 130)
  }

  /** Playing, but not moving: ask for the bytes at the current spot again. */
  nudge() {
    const el = this.current.el
    if (!el.src) return
    this.ensureGraph()
    el.currentTime = el.currentTime
    void el.play().catch(() => undefined)
  }

  /** Still not moving: load the song again and carry on from the same spot. */
  revive() {
    const deck = this.current
    const el = deck.el
    if (!el.src) return
    const at = el.currentTime
    deck.quietPause = false
    this.ensureGraph()
    el.src = el.src
    el.currentTime = at
    void el.play().catch(() => undefined)
  }

  stop() {
    this.pause()
    for (const d of this.decks) this.stopDeck(d)
  }

  seek(sec: number) {
    const deck = this.current
    const el = deck.el
    const d = this.duration
    const to = Math.max(0, d ? Math.min(sec, d - 0.25) : sec)
    if (deck.ended && to < d - 0.25) deck.ended = false
    el.currentTime = to
    this.emit("time")
  }

  setVolume(v: number) {
    this.volume = Math.max(0, Math.min(1, v))
    // Perceived loudness is closer to logarithmic; square the slider value.
    const linear = this.volume * this.volume
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(linear, this.ctx.currentTime, 0.02)
    this.applyLoudness()
  }

  /** Change the loudness correction of the song playing now (Settings → normalize). */
  setTrackGain(gainDb: number) {
    this.trackGain = db(gainDb)
    if (!this.ctx || this.fadeTimer) return
    const g = this.current.gain!.gain
    g.cancelScheduledValues(this.ctx.currentTime)
    g.setTargetAtTime(this.trackGain, this.ctx.currentTime, 0.15)
  }

  setEq(enabled: boolean, bands: number[]) {
    this.eqEnabled = enabled
    this.eqBands = bands
    this.applyEq()
  }

  private applyEq() {
    if (!this.ctx) return
    const now = this.ctx.currentTime
    const gains = eqDesign(this.eqEnabled ? this.eqBands : EQ_PRESETS.flat, this.ctx.sampleRate)
    this.eq.forEach((node, i) => node.gain.setTargetAtTime(gains[i], now, 0.03))
    this.preamp!.gain.setTargetAtTime(db(eqPreampDb(gains, this.ctx.sampleRate)), now, 0.03)
  }

  setEnhance(e: Enhance) {
    this.enhance = e
    this.applyEnhance()
  }

  /**
   * Puts the sound enhancement (enhance.ts) in the graph, or takes it out: the
   * new one fades in while the old one (or the direct connection, through a
   * stand-in gain) fades out, as the effects do (applyFx).
   */
  private applyEnhance() {
    const { ctx, mix, preamp } = this
    if (!ctx || !mix || !preamp) return
    const e = this.enhance
    const on = e.lowVolume || e.stage || e.filters.length > 0
    const key = on ? JSON.stringify([e.lowVolume, e.stage, e.filters]) : ""
    // Only the room can have changed.
    if ((this.enhanced?.key ?? "") === key) return this.applyLoudness()
    const now = ctx.currentTime
    let old = this.enhanced
    if (!old) {
      old = { ...this.passThrough(ctx, 1), key: "", loud: null }
      old.out.connect(preamp)
      mix.connect(old.input)
      mix.disconnect(preamp)
    }
    const oldGain = old.out.gain
    oldGain.cancelScheduledValues(now)
    oldGain.setValueAtTime(oldGain.value, now)
    oldGain.linearRampToValueAtTime(0, now + FX_FADE_SEC)
    const retired = old
    this.afterFade(now + FX_FADE_SEC, () => this.dismantle(retired, mix))
    const next = on ? this.buildEnhance(ctx, e, key) : { ...this.passThrough(ctx, 0), key: "", loud: null }
    next.out.gain.setValueAtTime(0, now)
    next.out.gain.linearRampToValueAtTime(1, now + FX_FADE_SEC)
    next.out.connect(preamp)
    mix.connect(next.input)
    this.enhanced = next
    this.applyLoudness(true)
    if (!on) {
      this.afterFade(now + FX_FADE_SEC, () => {
        if (this.enhanced !== next) return
        this.enhanced = null
        mix.connect(preamp)
        this.dismantle(next, mix)
      })
    }
  }

  private buildEnhance(ctx: AudioContext, e: Enhance, key: string): EnhanceGraph {
    const nodes: AudioNode[] = []
    const add = <T extends AudioNode>(node: T): T => (nodes.push(node), node)
    const gain = (v: number) => {
      const g = add(ctx.createGain())
      g.gain.value = v
      return g
    }
    const biquad = (f: HeadphoneFilter) => {
      const node = add(ctx.createBiquadFilter())
      node.type = f.kind === "p" ? "peaking" : f.kind === "l" ? "lowshelf" : "highshelf"
      node.frequency.value = f.hz
      node.gain.value = f.gain
      if (f.kind === "p") node.Q.value = f.q
      return node
    }
    const response = responseDb(e.filters, ctx.sampleRate)
    // Always two channels (see buildFx).
    const input = gain(db(preDb(response)))
    input.channelCount = 2
    input.channelCountMode = "explicit"
    input.channelInterpretation = "speakers"
    let last: AudioNode = input
    for (const f of e.filters) if (f.hz < ctx.sampleRate * 0.49) last = last.connect(biquad(f))
    if (e.stage && typeof ctx.createIIRFilter === "function") {
      // The low end of (L − R) / 2, partly taken from the left and given to the right.
      const split = add(ctx.createChannelSplitter(2))
      const merge = add(ctx.createChannelMerger(2))
      const left = gain(0.5)
      const right = gain(-0.5)
      const step = stageStep(ctx.sampleRate)
      const low = add(ctx.createIIRFilter([step], [1, step - 1]))
      last.connect(split)
      split.connect(merge, 0, 0)
      split.connect(merge, 1, 1)
      split.connect(left, 0)
      split.connect(right, 1)
      left.connect(low)
      right.connect(low)
      low.connect(gain(STAGE.side - 1)).connect(merge, 0, 0)
      low.connect(gain(1 - STAGE.side)).connect(merge, 0, 1)
      last = merge
    }
    let loud: EnhanceGraph["loud"] = null
    if (e.lowVolume || e.filters.length) {
      const pre = gain(1)
      const shelves = e.lowVolume ? loudShelves(0).map(biquad) : []
      last.connect(pre)
      last = shelves.reduce<AudioNode>((from, to) => from.connect(to), pre)
      loud = { pre, shelves, response }
    }
    const out = gain(0)
    last.connect(out)
    return { mode: "off", input, out, nodes, oscs: [], update: () => undefined, key, loud }
  }

  /** The low-volume part and the level follow the app's volume (the system's is not known here). */
  private applyLoudness(atOnce = false) {
    const ctx = this.ctx
    const loud = this.enhanced?.loud
    if (!ctx || !loud) return
    const own = sliderDb(this.volume)
    const shelves = loud.shelves.length ? loudShelves(own) : []
    const set = (param: AudioParam, v: number) => (atOnce ? param.setValueAtTime(v, ctx.currentTime) : param.setTargetAtTime(v, ctx.currentTime, LOUD_TAU))
    shelves.forEach((s, i) => set(loud.shelves[i].gain, s.gain))
    set(loud.pre.gain, db(loudPreDb(shelves, loud.response, own, ctx.sampleRate, this.enhance.roomDb)))
  }

  setSpeed(speed: number, keepPitch: boolean) {
    this.speed = cleanSpeed(speed)
    this.keepPitch = keepPitch
    for (const d of this.decks) this.applySpeed(d.el)
  }

  /** The browser changes the speed itself. The default too: a newly loaded song goes back to it. */
  private applySpeed(el: HTMLAudioElement) {
    const media = el as HTMLAudioElement & { webkitPreservesPitch?: boolean }
    if ("preservesPitch" in el) el.preservesPitch = this.keepPitch
    else media.webkitPreservesPitch = this.keepPitch
    el.defaultPlaybackRate = this.speed
    el.playbackRate = this.speed
  }

  setFx(mode: FxMode, amount: number) {
    this.fxMode = isFxMode(mode) ? mode : "off"
    this.fxAmount = amount
    this.applyFx()
  }

  /**
   * Puts the chosen effect in the graph, or moves the one there to the new
   * amount. A different effect is built anew and fades in while the old one
   * (or the direct connection, through a stand-in gain) fades out.
   */
  private applyFx() {
    const ctx = this.ctx
    const master = this.master
    if (!ctx || !master) return
    const last = this.eq[this.eq.length - 1]
    const now = ctx.currentTime
    const p = fxParams(this.fxMode, fxFraction(this.fxAmount))
    const current = this.fx
    if ((current?.mode ?? "off") === p.mode) {
      current?.update(p, now)
      return
    }
    // The way out: the effect there, or the direct connection, which a gain at
    // 1 takes over (in the same moment, so nothing changes) to fade it.
    let old = current
    if (!old) {
      old = this.passThrough(ctx, 1)
      old.out.connect(master)
      last.connect(old.input)
      last.disconnect(master)
    }
    const oldGain = old.out.gain
    oldGain.cancelScheduledValues(now)
    oldGain.setValueAtTime(oldGain.value, now)
    oldGain.linearRampToValueAtTime(0, now + FX_FADE_SEC)
    const retired = old
    this.afterFade(now + FX_FADE_SEC, () => this.dismantle(retired))
    // The way in.
    const next = p.mode === "off" ? this.passThrough(ctx, 0) : this.buildFx(ctx, p)
    next.out.gain.setValueAtTime(0, now)
    next.out.gain.linearRampToValueAtTime(1, now + FX_FADE_SEC)
    next.out.connect(master)
    last.connect(next.input)
    this.fx = next
    // Back to no effect: once the stand-in is at 1, the direct connection takes over again.
    if (p.mode === "off") {
      this.afterFade(now + FX_FADE_SEC, () => {
        if (this.fx !== next) return
        this.fx = null
        last.connect(master)
        this.dismantle(next)
      })
    }
  }

  /** Runs `fn` once the graph's clock is past `at` (at once while the output sleeps: then it is silent). */
  private afterFade(at: number, fn: () => void) {
    const check = () => {
      const ctx = this.ctx
      if (ctx && ctx.state === "running" && ctx.currentTime < at + 0.02) window.setTimeout(check, 50)
      else fn()
    }
    window.setTimeout(check, FX_RETIRE_MS)
  }

  private dismantle(g: FxGraph, from: AudioNode = this.eq[this.eq.length - 1]) {
    try {
      from.disconnect(g.input)
    } catch {
      // already apart
    }
    try {
      for (const osc of g.oscs) osc.stop()
    } catch {
      // never started
    }
    for (const node of g.nodes) node.disconnect()
  }

  /** A single gain: the stand-in for the direct connection while it fades. */
  private passThrough(ctx: AudioContext, level: number): FxGraph {
    const node = ctx.createGain()
    node.gain.value = level
    return { mode: "off", input: node, out: node, nodes: [node], oscs: [], update: () => undefined }
  }

  /** The reverb's impulse response (dsp-fx.ts freeverbImpulse), made once per sample rate and preset. */
  private impulse(ctx: AudioContext, preset: FreeverbPresetName): AudioBuffer {
    const key = `${ctx.sampleRate}:${preset}`
    let buffer = this.impulses.get(key)
    if (!buffer) {
      const [l, r] = freeverbImpulse(ctx.sampleRate, FREEVERB_PRESETS[preset])
      buffer = ctx.createBuffer(2, l.length, ctx.sampleRate)
      buffer.copyToChannel(l, 0)
      buffer.copyToChannel(r, 1)
      this.impulses.set(key, buffer)
    }
    return buffer
  }

  /**
   * One effect as the browser's own nodes (no worklet or script node: see
   * startCapture), from the formulas in dsp-fx.ts. Its `out` starts silent.
   */
  private buildFx(ctx: AudioContext, p: FxParams): FxGraph {
    const nodes: AudioNode[] = []
    const add = <T extends AudioNode>(node: T): T => (nodes.push(node), node)
    const gain = (v: number) => {
      const g = add(ctx.createGain())
      g.gain.value = v
      return g
    }
    // Always two channels in: a mono song is spread to both sides, so the
    // channel splits below see the same signal as for a stereo one.
    const input = gain(1)
    input.channelCount = 2
    input.channelCountMode = "explicit"
    input.channelInterpretation = "speakers"
    const out = gain(0)
    /** The reverb's input: the mono downmix (L + R) / 2. */
    const mono = () => {
      const g = gain(1)
      g.channelCount = 1
      g.channelCountMode = "explicit"
      g.channelInterpretation = "speakers"
      return g
    }
    const reverb = (preset: FreeverbPresetName) => {
      const c = add(ctx.createConvolver())
      // Before the buffer: the impulse response already has its level.
      c.normalize = false
      c.buffer = this.impulse(ctx, preset)
      return c
    }
    const filter = (type: "lowpass" | "highpass", hz: number) => {
      const f = add(ctx.createBiquadFilter())
      f.type = type
      f.frequency.value = hz
      // Butterworth (Web Audio takes this Q in dB).
      f.Q.value = BUTTERWORTH_Q_DB
      return f
    }
    /** The sides turned down to `side` (0: mono), as a matrix: its own part of each channel, and the other's. */
    const narrow = (side: number) => {
      const split = add(ctx.createChannelSplitter(2))
      const merge = add(ctx.createChannelMerger(2))
      const own = [gain((1 + side) / 2), gain((1 + side) / 2)]
      const other = [gain((1 - side) / 2), gain((1 - side) / 2)]
      input.connect(split)
      for (const ch of [0, 1]) {
        split.connect(own[ch], ch)
        own[ch].connect(merge, 0, ch)
        split.connect(other[ch], ch)
        other[ch].connect(merge, 0, 1 - ch)
      }
      return {
        node: merge,
        set: (to: number, now: number) => {
          for (const g of own) glide(g.gain, (1 + to) / 2, now)
          for (const g of other) glide(g.gain, (1 - to) / 2, now)
        },
      }
    }
    const glide = (param: AudioParam, v: number, now: number) => param.setTargetAtTime(v, now, FX_TAU)
    const oscs: OscillatorNode[] = []
    let update: FxGraph["update"] = () => undefined

    switch (p.mode) {
      case "8d": {
        // Each ear's level follows a slow sine; the sound itself is not touched.
        const mid = narrow(p.side)
        const split = add(ctx.createChannelSplitter(2))
        const merge = add(ctx.createChannelMerger(2))
        const swing = add(ctx.createOscillator())
        swing.frequency.value = p.rateHz
        const depth = gain(p.depth)
        swing.connect(depth)
        mid.node.connect(split)
        for (const ear of [0, 1] as const) {
          const curve = add(ctx.createWaveShaper())
          curve.curve = panGainCurve(ear)
          const level = gain(0)
          depth.connect(curve).connect(gain(p.level)).connect(level.gain)
          split.connect(level, ear)
          level.connect(merge, 0, ear)
        }
        swing.start(ctx.currentTime)
        oscs.push(swing)
        merge.connect(out)
        update = (q, now) => {
          if (q.mode === "8d") glide(depth.gain, q.depth, now)
        }
        break
      }
      case "hall": {
        const dry = gain(p.dry)
        input.connect(dry).connect(out)
        const wet = gain(p.wet)
        input.connect(mono()).connect(filter("highpass", p.highpassHz)).connect(reverb("hall")).connect(wet).connect(out)
        update = (q, now) => {
          if (q.mode !== "hall") return
          glide(dry.gain, q.dry, now)
          glide(wet.gain, q.wet, now)
        }
        break
      }
      case "wide": {
        // The M/S widening as a 2×2 matrix: L' = same·L + cross·R, R' = cross·L + same·R.
        const split = add(ctx.createChannelSplitter(2))
        const merge = add(ctx.createChannelMerger(2))
        const ll = gain(p.same)
        const rl = gain(p.cross)
        const lr = gain(p.cross)
        const rr = gain(p.same)
        input.connect(split)
        split.connect(ll, 0)
        split.connect(rl, 1)
        split.connect(lr, 0)
        split.connect(rr, 1)
        ll.connect(merge, 0, 0)
        rl.connect(merge, 0, 0)
        lr.connect(merge, 0, 1)
        rr.connect(merge, 0, 1)
        merge.connect(out)
        update = (q, now) => {
          if (q.mode !== "wide") return
          for (const g of [ll, rr]) glide(g.gain, q.same, now)
          for (const g of [rl, lr]) glide(g.gain, q.cross, now)
        }
        break
      }
      case "karaoke": {
        // Voices sit in the middle: keep the sides (S, mirrored on the right)
        // and the middle's low end (bass, kick), mixed with the original.
        const split = add(ctx.createChannelSplitter(2))
        const merge = add(ctx.createChannelMerger(2))
        input.connect(split)
        const sideL = [gain(0.5), gain(-0.5)]
        const sideR = [gain(-0.5), gain(0.5)]
        split.connect(sideL[0], 0)
        split.connect(sideL[1], 1)
        split.connect(sideR[0], 0)
        split.connect(sideR[1], 1)
        for (const g of sideL) g.connect(merge, 0, 0)
        for (const g of sideR) g.connect(merge, 0, 1)
        const low = filter("lowpass", p.lowpassHz)
        input.connect(mono()).connect(low)
        low.connect(merge, 0, 0)
        low.connect(merge, 0, 1)
        const wet = gain(p.wet)
        merge.connect(wet).connect(out)
        const dry = gain(p.dry)
        input.connect(dry).connect(out)
        update = (q, now) => {
          if (q.mode !== "karaoke") return
          glide(dry.gain, q.dry, now)
          glide(wet.gain, q.wet, now)
        }
        break
      }
      case "lofi": {
        const mid = narrow(p.side)
        const hp = filter("highpass", p.highpassHz)
        const lp = filter("lowpass", p.lowpassHz)
        const shaper = add(ctx.createWaveShaper())
        shaper.curve = softClipCurve(p.drive)
        shaper.oversample = "none"
        const level = gain(p.out)
        mid.node.connect(hp).connect(lp).connect(shaper).connect(level).connect(out)
        let drive = p.drive
        update = (q, now) => {
          if (q.mode !== "lofi") return
          mid.set(q.side, now)
          glide(hp.frequency, q.highpassHz, now)
          glide(level.gain, q.out, now)
          glide(lp.frequency, q.lowpassHz, now)
          if (q.drive !== drive) {
            drive = q.drive
            try {
              shaper.curve = softClipCurve(drive)
            } catch {
              // keeps the curve it has
            }
          }
        }
        break
      }
      case "nextroom": {
        // Through a wall: the highs gone, and a little of the other room's echo.
        const mid = narrow(p.side)
        const lp = filter("lowpass", p.lowpassHz)
        mid.node.connect(lp).connect(out)
        const wet = gain(p.wet)
        lp.connect(mono()).connect(reverb("small")).connect(wet).connect(out)
        update = (q, now) => {
          if (q.mode !== "nextroom") return
          mid.set(q.side, now)
          glide(lp.frequency, q.lowpassHz, now)
          glide(wet.gain, q.wet, now)
        }
        break
      }
      default:
        input.connect(out)
    }
    return { mode: p.mode, input, out, nodes, oscs, update }
  }

  /**
   * opus (WebM) where the web view plays it well, otherwise AAC (MP4). On macOS
   * the web view (WebKit) says it can play WebM, but reading a WebM file as it
   * downloads it misjudges the length and stops after a few seconds; AAC goes
   * through the system's own player there and plays to the end.
   */
  static preferredCodec(): "opus" | "aac" {
    if (/Macintosh|Mac OS X/.test(navigator.userAgent)) return "aac"
    const probe = document.createElement("audio")
    return probe.canPlayType('audio/webm; codecs="opus"') ? "opus" : "aac"
  }
}

/** The file claims clearly more than the song's real length (2% leeway for rounding). */
function overlong(el: HTMLAudioElement, length: number): boolean {
  return Number.isFinite(el.duration) && el.duration > length * 1.02 + 0.5
}
