import test from "node:test"
import assert from "node:assert/strict"
import { queueFor } from "../src/lib/queue-core.ts"

type S = { id: string; local?: boolean }
const isLocal = (s: S) => !!s.local
const list = (...ids: string[]): S[] => ids.map((id) => ({ id }))
const show = (q: { tracks: S[]; index: number }) => `${q.index}: ${q.tracks.map((x) => x.id).join(" ")}`

test("a search result plays alone: the other results are not its queue", () => {
  const results = list("Raf", "RAF", "Raf x Yildizlar", "Raf Simons")
  assert.equal(show(queueFor(results, 0, { single: true, isLocal })), "0: Raf")
  assert.equal(show(queueFor(results, 2, { single: true, isLocal })), "0: Raf x Yildizlar")
})

test("a playlist plays on from the song pressed", () => {
  assert.equal(show(queueFor(list("a", "b", "c"), 1, { isLocal })), "1: a b c")
})

test("a playlist with a filter goes on as the playlist, not as what the filter found", () => {
  const whole = list("a", "b", "raf", "c", "raf 2", "d")
  const found = [whole[2], whole[4]]
  assert.equal(show(queueFor(found, 1, { whole, isLocal })), "4: a b raf c raf 2 d")
  // A song the whole list does not hold (it changed meanwhile): what is shown.
  assert.equal(show(queueFor(list("x", "y"), 1, { whole, isLocal })), "1: x y")
})

test("the listener's own files play on: no radio knows them", () => {
  const files = [{ id: "f1", local: true }, { id: "f2", local: true }]
  assert.equal(show(queueFor(files, 0, { single: true, isLocal })), "0: f1 f2")
})

test("the list itself is never handed out: the queue is changed in place later", () => {
  const tracks = list("a", "b")
  assert.notEqual(queueFor(tracks, 0, { isLocal }).tracks, tracks)
})
