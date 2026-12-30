import test from "node:test"
import assert from "node:assert/strict"
import { radioSeeds } from "../src/lib/radio-core.ts"

type Q = { id: string; radio?: boolean; local?: boolean }
const mine = (id: string): Q => ({ id })
const pick = (id: string): Q => ({ id, radio: true })
const ids = (list: Q[]) => list.map((x) => x.id).join(" ")
const isLocal = (x: Q) => !!x.local

test("the song playing leads, then what played, newest first", () => {
  assert.equal(ids(radioSeeds([mine("a"), mine("b"), mine("c")], 2, isLocal)), "c b a")
})

test("the listener's choice is kept however many picks played since", () => {
  const queue = [mine("chosen"), ...Array.from({ length: 40 }, (_, i) => pick(`p${i}`))]
  const seeds = radioSeeds(queue, 40, isLocal)
  assert.equal(ids(seeds), "p39 p38 p37 p36 p35 p34 p33 chosen")
})

test("songs the listener queued next count, waiting radio picks do not", () => {
  assert.equal(ids(radioSeeds([mine("a"), mine("next"), pick("p1"), pick("p2")], 0, isLocal)), "a next")
})

test("the listener's own files are never named to the server", () => {
  assert.equal(ids(radioSeeds([{ id: "file", local: true }, mine("a"), mine("b")], 2, isLocal)), "b a")
})

test("never more than the server takes", () => {
  const queue = Array.from({ length: 80 }, (_, i) => mine(String(i)))
  assert.equal(radioSeeds(queue, 70, isLocal).length, 20)
  assert.deepEqual(radioSeeds(queue, 200, isLocal), [])
})
