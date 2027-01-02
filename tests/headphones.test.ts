// Headphones that set themselves up: the model read from the output's name
// (names as Windows, macOS and the headphones themselves give them), and what
// happens as the music moves from one output to another.

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { chooseHeadphone, headphoneStep, readHeadphone, readModels, recognise, removeHeadphone, type HeadphoneSettings, type OutputInfo } from "../src/lib/headphones-core.ts"

const models = readModels(readFileSync(new URL("../src/data/headphones.txt", import.meta.url), "utf8"))
const out = (name: string, more: Partial<OutputInfo> = {}): OutputInfo => ({ id: `id:${name}`, name, kind: "unknown", appleModel: null, ...more })
const sure = (name: string, more?: Partial<OutputInfo>) => recognise(models, out(name, more)).sure?.name ?? null
const asked = (name: string, more?: Partial<OutputInfo>) => recognise(models, out(name, more)).ask.map((m) => m.name)

test("the very model is read from the name, as each system writes it", () => {
  for (const [name, want] of [
    ["WH-1000XM4", "Sony WH-1000XM4 (ANC on)"],
    ["Headphones (WH-1000XM4 Stereo)", "Sony WH-1000XM4 (ANC on)"],
    ["Headset (WH-1000XM4 Hands-Free AG Audio)", "Sony WH-1000XM4 (ANC on)"],
    ["Kulaklıklar (2- WH-1000XM5)", "Sony WH-1000XM5"],
    ["LE_WH-1000XM6", "Sony WH-1000XM6"],
    ["Galaxy Buds2 Pro (1A2B)", "Samsung Galaxy Buds2 Pro (ANC mode)"],
    ["Alex's Galaxy Buds Pro", "Samsung Galaxy Buds Pro"],
    ["Bose QC35 II", "Bose QuietComfort 35 II"],
    ["Bose QC Ultra Headphones", "Bose QuietComfort Ultra Headphones"],
    ["Bose NC 700 Headphones", "Bose Noise Cancelling Headphones 700"],
    ["JBL TUNE 760NC", "JBL Tune 760NC"],
    ["soundcore Life Q30", "Anker Soundcore Life Q30 (ANC on)"],
    ["Nothing Ear (a)", "Nothing ear (a)"],
    ["Nothing ear (2)", "Nothing ear (2)"],
    ["MOMENTUM 4", "Sennheiser Momentum 4 Wireless"],
    ["HUAWEI FreeBuds 5i", "Huawei Freebuds 5i (ANC on)"],
    ["Alex’s Beats Studio Buds", "Beats Studio Buds"],
    ["Speakers (HyperX Cloud II Wireless)", "HyperX Cloud II Wireless"],
    ["Logitech G733 Gaming Headset", "Logitech G733 LIGHTSPEED"],
    ["EAH-AZ80", "Technics EAH-AZ80"],
  ])
    assert.equal(sure(name), want, name)
})

test("another model, or anything that is not headphones, is left alone", () => {
  for (const name of [
    "CMF Buds Pro 2", "JBL Tune 510BT", "SteelSeries Arctis 7", "Redmi Buds 4 Active", "WH-1000XM4 Pro", "Galaxy Buds9",
    "Speakers (Realtek(R) Audio)", "MacBook Pro Speakers", "USB Audio CODEC", "JBL Flip 5", "Marshall Emberton II", "Bose SoundLink Flex", "DELL U2720Q", "LG TV",
    "External Headphones", "Scarlett 2i2 USB", "FiiO K7", "Echo Dot-1AB", "Ultra", "PRO 2", "H9", "T5", "", "   ", "()",
  ]) {
    assert.equal(sure(name), null, name)
    assert.deepEqual(asked(name), [], name)
  }
  assert.equal(sure("WH-1000XM4", { kind: "speakers" }), null)
})

test("AirPods: the model number decides, without it the listener is asked", () => {
  assert.equal(sure("Alex's AirPods Pro", { appleModel: "200e" }), "Apple AirPods Pro")
  assert.equal(sure("Anything", { appleModel: "2024" }), "Apple AirPods Pro 2 (ANC mode)")
  assert.deepEqual(asked("Alex's AirPods Pro"), ["Apple AirPods Pro", "Apple AirPods Pro 2 (ANC mode)"])
  assert.equal(asked("AirPods").length, 3)
  assert.deepEqual(asked("AirPods Max"), ["Apple AirPods Max"])
  // Pro 3: not measured, so neither set nor asked. Beats with a number go by their name.
  assert.deepEqual(recognise(models, out("Alex's AirPods Pro", { appleModel: "2027" })), { sure: null, ask: [] })
  assert.equal(sure("Beats Studio Pro", { appleModel: "2017" }), "Beats Studio Pro")
})

test("every model with a brand is found by its own full name, or is one of those asked about", () => {
  let missed = 0
  for (const m of models) {
    const r = recognise(models, out(m.name.replace(/\s*\([^)]{3,}\)/g, "")))
    if (!r.sure && !r.ask.length) missed++
  }
  assert.ok(missed < models.length * 0.02, `${missed} of ${models.length}`)
})

const none: HeadphoneSettings = { enhance: true, headphoneStage: false, headphone: null, headphoneOutput: null, headphonesKnown: [] }
const list = () => models
const xm4 = out("WH-1000XM4")
const buds = out("Galaxy Buds FE")
const speakers = out("MacBook Pro Speakers", { kind: "speakers" })

test("headphones come on by themselves, and each keeps its own", () => {
  const a = headphoneStep(none, xm4, list)
  assert.equal(a.found?.name, "Sony WH-1000XM4 (ANC on)")
  let s = { ...none, ...a.patch }
  assert.equal(s.headphoneOutput, xm4.id)
  // The same output again, and speakers: nothing to do (the engine pauses it there).
  assert.equal(headphoneStep(s, xm4, list).patch, null)
  assert.equal(headphoneStep(s, speakers, list).patch, null)
  const b = headphoneStep(s, buds, list)
  assert.equal(b.found?.name, "Samsung Galaxy Buds FE")
  s = { ...s, ...b.patch }
  // Back to the first: its own again, without a word.
  const c = headphoneStep(s, xm4, () => assert.fail("met before: the list is not needed"))
  assert.equal(c.found, undefined)
  s = { ...s, ...c.patch }
  assert.deepEqual([s.headphone?.name, s.headphoneOutput, s.headphonesKnown.length], ["Sony WH-1000XM4 (ANC on)", xm4.id, 2])
})

test("taken off, it stays off; off, or on every output, nothing is touched", () => {
  let s = { ...none, ...headphoneStep(none, xm4, list).patch }
  s = { ...s, ...removeHeadphone(s, xm4.id) }
  assert.equal(s.headphone, null)
  assert.deepEqual(headphoneStep(s, xm4, list), { patch: null })
  assert.deepEqual(headphoneStep({ ...none, enhance: false }, xm4, list), { patch: null })
  const every = { ...none, headphone: readHeadphone(models[0]) }
  assert.deepEqual(headphoneStep(every, xm4, list), { patch: null })
  // Removed there: not back on the output playing.
  const off = { ...every, ...removeHeadphone(every, xm4.id) }
  assert.deepEqual(headphoneStep(off, xm4, list), { patch: null })
})

test("asked once, and the answer is for the headphones that play", () => {
  const pods = out("AirPods Pro")
  const a = headphoneStep(none, pods, list)
  assert.equal(a.ask?.length, 2)
  let s = { ...none, ...a.patch }
  assert.equal(s.headphone, null)
  assert.deepEqual(headphoneStep(s, pods, list), { patch: null })
  s = { ...s, ...chooseHeadphone(s, pods, readHeadphone(a.ask![1])) }
  assert.deepEqual([s.headphone?.name, s.headphoneOutput], ["Apple AirPods Pro 2 (ANC mode)", pods.id])
  // Another model chosen while speakers play is still for the headphones.
  s = { ...s, ...chooseHeadphone(s, speakers, readHeadphone(a.ask![0])) }
  assert.deepEqual([s.headphone?.name, s.headphoneOutput], ["Apple AirPods Pro", pods.id])
  // The stage goes along from one pair to the next.
  const moved = headphoneStep({ ...s, headphoneStage: true }, xm4, list)
  assert.equal(moved.patch?.headphoneOutput, xm4.id)
  assert.equal(moved.patch?.headphonesKnown?.find((k) => k.output === pods.id)?.headphone?.name, "Apple AirPods Pro")
})

test("the ones met last are remembered", () => {
  let s = none
  for (let i = 0; i < 30; i++) s = { ...s, ...headphoneStep(s, { ...xm4, id: `bt:${i}` }, list).patch }
  assert.equal(s.headphonesKnown.length, 12)
  assert.equal(s.headphonesKnown.at(-1)?.output, "bt:29")
})
