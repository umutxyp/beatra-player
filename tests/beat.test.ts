import { test } from "node:test"
import assert from "node:assert/strict"
import { BandQueue, GlowFollower, type Bands, type Glow } from "../src/lib/beat-core.ts"

const FRAME = 1000 / 60

/** Feeds `seconds` of bands from `at(timeSec)`; returns every output with its time. */
function run(f: GlowFollower, seconds: number, at: (t: number) => Bands): (Glow & { t: number })[] {
  const out: (Glow & { t: number })[] = []
  for (let i = 0; i < seconds * 60; i++) out.push({ ...f.step(at(i / 60), FRAME), t: i / 60 })
  return out
}
/** A drum struck every `every` seconds: `peak` over `bed`, fading in about 0.1 s. */
const drum = (t: number, every: number, bed: number, peak: number) => bed + (peak - bed) * Math.exp(-(t % every) / 0.06)

test("a steady sound makes no beat, loud or quiet, and glows full", () => {
  for (const level of [0.95, 0.2]) {
    const last = run(new GlowFollower(), 6, () => [level, level, level]).at(-1)!
    assert.ok(last.kick < 0.02, JSON.stringify(last))
    assert.ok(last.body > 0.9)
  }
})

test("every kick shows, at once, over a loud song and a quiet one", () => {
  for (const [bed, peak] of [[0.7, 1], [0.05, 0.22]]) {
    const out = run(new GlowFollower(), 10, (t) => [drum(t, 0.5, bed, peak), 0.3, 0.1])
    for (let beat = 6; beat < 9.5; beat += 0.5) {
      const near = out.filter((o) => o.t >= beat - 1e-6 && o.t < beat + 0.07)
      const before = out.filter((o) => o.t >= beat - 0.05 && o.t < beat - 1e-6)
      assert.ok(Math.max(...near.map((o) => o.kick)) > 0.4, `bed ${bed}, beat ${beat}: ${near.map((o) => o.kick.toFixed(2))}`)
      assert.ok(Math.max(...before.map((o) => o.kick)) < 0.3, `bed ${bed}, before ${beat}: ${before.map((o) => o.kick.toFixed(2))}`)
    }
  }
})

test("a song without drums moves with its plucked notes, a little less", () => {
  const out = run(new GlowFollower(), 10, (t) => [0.05, drum(t, 0.6, 0.1, 0.5), 0.02]).filter((o) => o.t > 5)
  const high = Math.max(...out.map((o) => o.kick))
  assert.ok(high > 0.2 && high < 0.5, `${high}`)
})

test("the hi-hats alone leave it calm", () => {
  const out = run(new GlowFollower(), 8, (t) => [0.4, 0.3, drum(t, 0.25, 0.05, 0.4)]).filter((o) => o.t > 4)
  assert.ok(Math.max(...out.map((o) => o.kick)) < 0.05)
})

test("it breathes: no frame moves it by much", () => {
  const out = run(new GlowFollower(), 10, (t) => [drum(t, 0.5, 0.1, 1), 0.3, 0.1])
  for (let i = 61; i < out.length; i++) assert.ok(Math.abs(out[i].kick - out[i - 1].kick) < 0.35, `${out[i].t}`)
})

test("a chorus is fuller than its verse", () => {
  const out = run(new GlowFollower(), 24, (t) => (t % 12 < 6 ? [0.2, 0.2, 0.1] : [0.7, 0.6, 0.2]))
  const at = (t: number) => out.find((o) => o.t >= t)!.body
  assert.ok(at(17) < 0.45, `verse ${at(17)}`)
  assert.ok(at(23) > 0.85, `chorus ${at(23)}`)
})

test("nothing heard brings it to rest", () => {
  const f = new GlowFollower()
  run(f, 4, (t) => [drum(t, 0.5, 0.3, 0.9), 0.4, 0.2])
  let last: Glow = f.step(null, FRAME)
  for (let i = 0; i < 200; i++) last = f.decay(FRAME)
  assert.deepEqual(last, { kick: 0, body: 0 })
})

/** A report of `n` readings of 11 ms from `due` ms on; the low band says which reading it is. */
const report = (due: number, n: number, from: number) => Array.from({ length: n }, (_, i) => [due + i * 11, from + i, 0, 0]).flat()

test("a reading is given when it is heard, not when it is reported", () => {
  const q = new BandQueue()
  q.push(report(300, 4, 1), 1000)
  assert.equal(q.read(1000), null)
  assert.equal(q.read(1290), null)
  assert.equal(q.read(1300)![0], 1)
  assert.ok(Math.abs(q.read(1316.5)![0] - 2.5) < 1e-9, "between two, a mix")
  assert.equal(q.read(1334)![0], 4)
  assert.equal(q.read(1500), null)
})

test("reports a little early or late still follow one another evenly", () => {
  const q = new BandQueue()
  const wobble = [0, 14, -9, 11, -13, 6, 0, -8, 12, -4]
  for (let i = 0; i < 40; i++) q.push(report(300 + wobble[i % wobble.length], 4, i * 4), i * 44)
  let before = q.read(301)![0]
  for (let t = 312; t < 1700; t += 11) {
    const v = q.read(t)![0]
    assert.ok(v - before > 0.6 && v - before < 1.4, `at ${t}: ${before} → ${v}`)
    before = v
  }
})

test("a seek drops what is not heard any more", () => {
  const q = new BandQueue()
  q.push(report(300, 20, 0), 0)
  // The ring was emptied: the new place is heard in 60 ms.
  q.push(report(60, 40, 500), 100)
  assert.equal(q.read(160)![0], 500)
  assert.ok(q.read(400)![0] > 500)
})

test("a pause holds what was still to come", () => {
  const q = new BandQueue()
  q.push(report(100, 10, 1), 0)
  q.shift(5000)
  assert.equal(q.read(150), null)
  assert.equal(q.read(5100)![0], 1)
})
