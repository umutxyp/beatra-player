/**
 * What the cover's glow in Now Playing (ui/coverMotion.ts) is drawn from: the
 * strength of three bands of the music (the kick and the bass, the middle,
 * the top; 0–1 each) at the moment they are heard, and what of it to show.
 */

export type Bands = readonly [low: number, mid: number, top: number]

interface Reading {
  at: number
  bands: Bands
}

/** A report's readings may be off by this much (ms) and still carry on from the last report. */
const JITTER = 45
/** Readings further apart than this (ms) are not joined: there was nothing between them. */
const GAP = 120

/**
 * The native engine mixes a song about 0.3 s ahead of the speaker, and says
 * for each reading in how many milliseconds it is heard. They wait here until
 * then, so what is drawn is what is heard.
 */
export class BandQueue {
  private list: Reading[] = []
  private spacing = 512 / 48

  /** A report's numbers, four a reading (ms until heard, low, mid, top), received at `now`. */
  push(numbers: readonly number[] | undefined, now: number) {
    const count = Math.floor((numbers?.length ?? 0) / 4)
    if (!numbers || !count) return
    const first = now + numbers[0]
    if (count > 1) {
      const step = (numbers[(count - 1) * 4] - numbers[0]) / (count - 1)
      if (step > 1 && step < GAP) this.spacing = step
    }
    // Reports arrive a few milliseconds early or late, and the device takes its
    // sound in chunks: the readings follow one another evenly all the same, so
    // the new ones go where they belong, drawn gently towards the clock.
    const last = this.list[this.list.length - 1]
    let start = first
    if (last) {
      const expected = last.at + this.spacing
      if (Math.abs(first - expected) < JITTER) start = expected + (first - expected) * 0.12
      // Well before the last one: a seek or another song. What was still to come is not heard any more.
      else if (first < expected) this.list = this.list.filter((r) => r.at < first)
    }
    for (let i = 0; i < count; i++) {
      this.list.push({ at: start + (numbers[i * 4] - numbers[0]), bands: [numbers[i * 4 + 1], numbers[i * 4 + 2], numbers[i * 4 + 3]] })
    }
    if (this.list.length > 400) this.list.splice(0, this.list.length - 400)
  }

  /** The bands heard at `now` (between two readings, a mix of both); null when nothing is known of that moment. */
  read(now: number): Bands | null {
    const list = this.list
    let i = 0
    while (i < list.length && list[i].at <= now) i++
    // The one just heard stays, to mix with the next.
    if (i > 1) {
      list.splice(0, i - 1)
      i = 1
    }
    if (i === 0) return null
    const a = list[0]
    const b = list[1]
    if (!b || b.at - a.at > GAP) return now - a.at < JITTER ? a.bands : null
    const k = (now - a.at) / (b.at - a.at || 1)
    return [mix(a.bands[0], b.bands[0], k), mix(a.bands[1], b.bands[1], k), mix(a.bands[2], b.bands[2], k)]
  }

  /** The music stood still for `ms` (a pause): what was to come comes that much later. */
  shift(ms: number) {
    for (const r of this.list) r.at += ms
  }

  clear() {
    this.list = []
  }
}

/** What is shown, 0–1 each. */
export interface Glow {
  /** Jumps on a drum or a plucked note and falls back. */
  kick: number
  /** How full the music is, against the song's own loudest: verses low, choruses high; moves slowly. */
  body: number
  /** The hi-hats and the consonants: short and light. */
  air: number
}

/** Hears a band's strikes: how far it rises above what it just was, against the song's own strongest strikes. */
class Strikes {
  private floor = 0
  private usual = 0
  private peak = 0
  /** Strikes weaker than this stay small, however quiet the song. */
  private readonly least: number

  constructor(least: number) {
    this.least = least
  }

  start(v: number) {
    this.floor = v
    this.usual = 0
    this.peak = 0
  }

  step(v: number, dt: number): number {
    // The floor follows a fall quickly and a rise slowly: a held note stops counting by itself.
    this.floor += (v - this.floor) * ease(dt, v < this.floor ? 60 : 170)
    const rise = Math.max(0, v - this.floor)
    // What the band does all the time (a bass line's wobble, noise) is not a strike.
    this.usual += (rise - this.usual) * ease(dt, 1200)
    const strike = Math.max(0, rise - this.usual * 1.3)
    this.peak = Math.max(strike, this.peak * Math.exp(-dt / 7000))
    return clamp(strike / (Math.max(this.peak, this.least) * 0.8))
  }
}

/**
 * Turns the bands into what the glow shows. Everything is measured against the
 * song itself, so a quiet recording glows like a loud one, and a steady sound
 * makes no beats.
 */
export class GlowFollower {
  private low = new Strikes(0.07)
  private mid = new Strikes(0.07)
  private top = new Strikes(0.05)
  private loudest = 0
  private started = false
  private out: Glow = { kick: 0, body: 0, air: 0 }

  /** The bands heard now (null: nothing known), `dtMs` after the last. */
  step(bands: Bands | null, dtMs: number): Glow {
    const dt = clampDt(dtMs)
    if (!bands) return this.decay(dt)
    const [low, mid, top] = bands
    if (!this.started) {
      this.low.start(low)
      this.mid.start(mid)
      this.top.start(top)
      // A quiet beginning starts dim; a quiet recording finds its own measure in a while.
      this.loudest = 0.35
      this.started = true
    }
    // Drums lead; in a song without them, plucked strings and keys do.
    const kick = Math.max(this.low.step(low, dt), this.mid.step(mid, dt) * 0.55)
    const air = this.top.step(top, dt)
    const loud = Math.hypot(low, mid)
    this.loudest = Math.max(loud, this.loudest * Math.exp(-dt / 25000), 0.05)
    const body = clamp(loud / this.loudest)
    const o = this.out
    this.out = {
      kick: o.kick + (kick - o.kick) * ease(dt, kick > o.kick ? 14 : 190),
      body: o.body + (body - o.body) * ease(dt, 420),
      air: o.air + (air - o.air) * ease(dt, air > o.air ? 12 : 110),
    }
    return this.out
  }

  /** Nothing is heard (paused): back to rest. */
  decay(dtMs: number): Glow {
    const dt = clampDt(dtMs)
    const rest = (v: number, tau: number) => {
      const next = v * Math.exp(-dt / tau)
      return next < 0.002 ? 0 : next
    }
    this.out = { kick: rest(this.out.kick, 160), body: rest(this.out.body, 320), air: rest(this.out.air, 110) }
    return this.out
  }

  /** Forget the song (a new one, or after a pause); what is shown moves on from where it is. */
  reset() {
    this.started = false
  }
}

function mix(a: number, b: number, k: number): number {
  return a + (b - a) * clamp(k)
}

function clampDt(dt: number): number {
  return Math.min(Math.max(dt, 0), 250)
}

/** How far a value moves towards its target in `dt` ms, for a time constant of `tau` ms. */
function ease(dt: number, tau: number): number {
  return 1 - Math.exp(-dt / tau)
}

function clamp(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}
