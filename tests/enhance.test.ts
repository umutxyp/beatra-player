// Sound enhancement: the sums (src/player/enhance.ts), the list of headphone
// models and the search in it (src/lib/headphones-core.ts).

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { LEVEL_ROOM_DB, MAX_FILTERS, enhanceOf, filterDb, loudPreDb, loudShelves, preDb, responseDb, sliderDb, validFilter, type HeadphoneFilter } from "../src/player/enhance.ts"
import { findModels, readHeadphone, readModels } from "../src/lib/headphones-core.ts"

const close = (a: number, b: number, eps: number, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} ≠ ${b}`)
const models = readModels(readFileSync(new URL("../src/data/headphones.txt", import.meta.url), "utf8"))
const model = (name: string) => readHeadphone(models.find((m) => m.name === name)!)
const sumDb = (filters: readonly HeadphoneFilter[], f: number) => filters.reduce((s, x) => s + filterDb(x, f), 0)

test("every model of the list is read, and its filters are ones the engine takes", () => {
  assert.ok(models.length > 5000)
  assert.equal(new Set(models.map((m) => m.name)).size, models.length)
  for (const m of models) {
    const h = readHeadphone(m)
    assert.ok(h.filters.length > 0 && h.filters.length <= MAX_FILTERS, m.name)
    for (const f of h.filters) assert.ok(validFilter(f), `${m.name}: ${JSON.stringify(f)}`)
    assert.ok(m.name.length <= 120, m.name)
  }
})

test("a model is found as people type it", () => {
  const first = (q: string) => findModels(models, q)[0]?.name
  assert.equal(first("wh1000xm4"), "Sony WH-1000XM4")
  assert.equal(first("sony wh 1000 xm4"), "Sony WH-1000XM4")
  assert.equal(first("hd650"), "Sennheiser HD 650")
  assert.equal(first("HD 650 sennheiser"), "Sennheiser HD 650")
  assert.equal(first("airpods pro"), "Apple AirPods Pro")
  assert.equal(first("AİRPODS PRO"), "Apple AirPods Pro")
  assert.ok(findModels(models, "airpods pro 2").length >= 2)
  assert.deepEqual(findModels(models, "  "), [])
  assert.deepEqual(findModels(models, "-"), [])
  assert.deepEqual(findModels(models, "no such headphone"), [])
  assert.equal(findModels(models, "sony", 60).length, 60)
})

const NUMBERS: [number, number][] = [[30, 5.825], [60, 3.768], [105, 0.158], [400, -0.689], [1227, -1.121], [3169, -1.33], [5332, 0.02], [8800, 4.352], [16000, -1.566]]

// The same numbers stand in the native engine's tests (enhance.rs).
test("the filters do what the native engine's do", () => {
  const hd650 = model("Sennheiser HD 650").filters
  for (const [hz, want] of NUMBERS) close(sumDb(hd650, hz), want, 0.01, `${hz} Hz`)
  const pre = preDb(responseDb(hd650))
  assert.ok(pre < 0)
  for (const v of responseDb(hd650)) assert.ok(v + pre <= 1e-9)
  // Nothing above what an output can carry.
  assert.equal(filterDb({ kind: "p", hz: 20000, gain: 6, q: 1 }, 1000, 32000), 0)
  assert.equal(preDb([-3, -1]), 0)
})

test("low volume: nothing at an ordinary volume, bass and treble back at a low one, never past what the app took off", () => {
  assert.equal(sliderDb(1), 0)
  close(sliderDb(0.5), 12.04, 0.01)
  assert.equal(sliderDb(0), 120)
  assert.ok(loudShelves(10).every((s) => s.gain === 0))
  assert.deepEqual(loudShelves(38), loudShelves(90))
  assert.ok(loudShelves(Number.NaN).every((s) => s.gain === 0))
  // ISO 226:2003, what the ear loses against 1 kHz from 80 to 60 phon: 60 % of it.
  const d = loudShelves(30)
  for (const [hz, lost] of [[63, 8.2], [125, 5.6], [1000, 0], [4000, 0]]) close(sumDb(d, hz), lost * 0.6, 0.9, `${hz} Hz`)
  const flat = responseDb([])
  for (const volume of [0.9, 0.6, 0.4, 0.25, 0.1]) {
    const own = sliderDb(volume)
    const shelves = loudShelves(own)
    const level = loudPreDb(shelves, flat, own)
    assert.ok(level <= 0)
    for (const v of responseDb(shelves)) assert.ok(v + level - own <= 1e-9, `${volume}`)
  }
})

// As the native engine's test "what_there_is_room_for_is_not_taken_back".
test("what there is room for is not taken back, and never more is given than was taken", () => {
  const hd650 = responseDb(model("Sennheiser HD 650").filters)
  const taken = preDb(hd650)
  const total = (own: number, room: number) => taken + loudPreDb([], hd650, own, 48000, room)
  close(total(0, 0), taken, 1e-9)
  close(total(0, 4), taken + 4, 1e-9)
  // The app turned down is room too; no more than what was taken comes back.
  close(total(12, 0), 0, 1e-9)
  close(total(3, 99), 0, 1e-9)
  for (const own of [0, 5, 20, 40])
    for (const room of [0, LEVEL_ROOM_DB]) {
      const shelves = loudShelves(own + 10)
      const level = taken + loudPreDb(shelves, hd650, own, 48000, room)
      assert.ok(level <= 1e-9)
      for (const [i, v] of responseDb(shelves).entries()) assert.ok(v + hd650[i] + level <= own + room + 1e-9, `${own} ${room}`)
    }
})

test("the switch turns all of it off, and the output only goes along with the headphones' parts", () => {
  const filters = model("Sony WH-1000XM4").filters
  const s = { enhance: true, enhanceLowVolume: true, headphoneStage: true, headphone: { name: "x", filters }, headphoneOutput: "usb" }
  assert.deepEqual(enhanceOf(s), { lowVolume: true, stage: true, filters, device: "usb", roomDb: 0 })
  assert.equal(enhanceOf(s, LEVEL_ROOM_DB).roomDb, LEVEL_ROOM_DB)
  assert.deepEqual(enhanceOf({ ...s, enhance: false }, LEVEL_ROOM_DB), { lowVolume: false, stage: false, filters: [], device: null, roomDb: 0 })
  assert.equal(enhanceOf({ ...s, headphoneStage: false, headphone: null }).device, null)
  const bad = { kind: "p" as const, hz: 1000, gain: 40, q: 1 }
  assert.deepEqual(enhanceOf({ ...s, headphone: { name: "x", filters: [bad] } }).filters, [])
  assert.equal(enhanceOf({ ...s, headphone: { name: "x", filters: Array(30).fill(filters[0]) } }).filters.length, MAX_FILTERS)
})
