// The list of headphone models (src/data/headphones.txt, made by
// scripts/make-headphones.py) and the search in it, apart from the page so it
// can be tested on its own.

import type { FilterKind, Headphone, HeadphoneFilter } from "../player/enhance"

/** As names are compared: no case, no accents, and the Turkish ı is an i. */
function fold(s: string): string {
  return s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/ı/g, "i")
}

/** One line of the list, its filters not read yet: there are thousands. */
export interface HeadphoneModel {
  name: string
  /** As it is compared. */
  key: string
  filters: string
}

export function readModels(text: string): HeadphoneModel[] {
  const out: HeadphoneModel[] = []
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t")
    if (tab <= 0 || line[0] === "#") continue
    const name = line.slice(0, tab)
    out.push({ name, key: fold(name), filters: line.slice(tab + 1).trim() })
  }
  return out
}

/** A model with its filters ("l105,64,70" is a low shelf at 105 Hz, 6.4 dB, Q 0.7). */
export function readHeadphone(m: HeadphoneModel): Headphone {
  const filters = m.filters.split(" ").map((f): HeadphoneFilter => {
    const [hz, gain, q] = f.slice(1).split(",").map(Number)
    return { kind: f[0] as FilterKind, hz, gain: gain / 10, q: q / 100 }
  })
  return { name: m.name, filters }
}

/** Letters and digits stuck together as people type them: "wh1000xm4" finds "WH-1000XM4". */
const tight = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, "")

/**
 * The models with every word typed in their name, the closest first: the
 * plain model before its variants ("(ANC on)"), names that start with what
 * was typed before those that only contain it.
 */
export function findModels(models: readonly HeadphoneModel[], query: string, max = 60): HeadphoneModel[] {
  const words = fold(query).split(/\s+/).map(tight).filter(Boolean)
  if (!words.length) return []
  const all = words.join("")
  const found: { m: HeadphoneModel; rank: number }[] = []
  for (const m of models) {
    const key = tight(m.key)
    if (!words.every((w) => key.includes(w))) continue
    const at = key.indexOf(all)
    // What follows the words typed: nothing is the very model; a digit right after them is another one.
    const rest = at >= 0 ? key.slice(at + all.length) : ""
    const rank = (at < 0 ? 400 : at === 0 ? 0 : 100) + (at >= 0 && !rest ? 0 : 20) + (/^\d/.test(rest) && /\d$/.test(all) ? 200 : 0) + (m.name.includes("(") ? 40 : 0) + Math.min(19, m.name.length / 5)
    found.push({ m, rank })
  }
  return found
    .sort((a, b) => a.rank - b.rank || (a.m.name < b.m.name ? -1 : 1))
    .slice(0, max)
    .map((f) => f.m)
}

// ── Recognising the headphones in use ─────────────────────────────────────

/** An output as the native side describes it (src-tauri/src/audio/outputinfo.rs). */
export interface OutputInfo {
  id: string
  /** As the system names it: "WH-1000XM4", "Headphones (WH-1000XM4 Stereo)", "Alex's AirPods Pro". */
  name: string
  kind: "speakers" | "headphones" | "unknown"
  /** Apple's own number for the model, on macOS. */
  appleModel: string | null
}

export interface Recognised {
  /** The very model, without a doubt. */
  sure: HeadphoneModel | null
  /** Headphones, but which of these the name does not tell: worth asking, once. */
  ask: HeadphoneModel[]
}

const NOTHING: Recognised = { sure: null, ask: [] }

/** Apple's numbers (macOS' own table of Bluetooth products). One that is not here has not been measured. */
const APPLE_MODELS: Record<string, string> = {
  "2002": "Apple AirPods (1st generation)",
  "200f": "Apple AirPods 2",
  "2013": "Apple AirPods 3",
  "2019": "Apple AirPods 4",
  "200e": "Apple AirPods Pro",
  "2014": "Apple AirPods Pro 2 (ANC mode)",
  "2024": "Apple AirPods Pro 2 (ANC mode)",
  "200a": "Apple AirPods Max",
  "201f": "Apple AirPods Max",
}

/** Elsewhere AirPods only say their kind, never which generation they are. */
const AIRPODS: [RegExp, string[]][] = [
  [/airpods ?pro/, ["200e", "2014"]],
  [/airpods ?max/, ["200a"]],
  [/airpods/, ["200f", "2013", "2019"]],
]

/** Brands of two words; every other brand is the name's first. */
const TWO_WORDS = new Set(["bang olufsen", "bowers wilkins", "audio technica", "ultimate ears", "turtle beach"])
/** What stands around a model's name without being part of it. */
const AROUND = new Set("stereo hands free handsfree ag audio headphones headphone headset gaming earbuds earphones wireless bluetooth bt le tws a2dp hfp".split(" "))
/** What a model's name ends with and its owner's computer often leaves out. */
const ENDINGS = new Set("wireless bluetooth lightspeed gaming headphones headphone headset earbuds earphones".split(" "))
/** Families known by their name without the brand. */
const FAMILIES = /^(galaxybuds|freebuds|freeclip|pixelbuds|quietcomfort|beoplay|momentum|soundcore|powerbeats|arctisnova)/

/** A name's words, as they are compared: "+" is a word of its own, and Bose's own short names are written out. */
const words = (s: string) =>
  fold(s)
    .replace(/\+/g, " plus ")
    .replace(/\bqc ?(?=\d|ultra|se\b|earbuds|headphones)/g, "quietcomfort ")
    .replace(/\bbose nc 700( headphones)?/g, "bose noise cancelling headphones 700")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)

interface Known {
  /** The name's words without what is in brackets; the models that share it differ in how they were measured. */
  base: string[]
  models: HeadphoneModel[]
}

interface Names {
  /** With the brand, and without it: two models of different brands may share the second. */
  full: Map<string, Known[]>
  bare: Map<string, Known[]>
  /** Every brand's first word. */
  brands: Set<string>
}

function namesOf(models: readonly HeadphoneModel[]): Names {
  const known = new Map<string, Known>()
  for (const m of models) {
    // "(ANC on)" says how it was measured; the "(2)" of "Nothing ear (2)" is its name.
    const base = words(m.name.replace(/\([^)]{3,}\)/g, " "))
    const key = base.join("")
    const k = known.get(key)
    if (k) k.models.push(m)
    else known.set(key, { base, models: [m] })
  }
  const names: Names = { full: new Map(), bare: new Map(), brands: new Set() }
  const late: [Map<string, Known[]>, string, Known][] = []
  const add = (map: Map<string, Known[]>, key: string, k: Known) => {
    const there = map.get(key)
    if (!there) map.set(key, [k])
    else if (!there.includes(k)) there.push(k)
  }
  for (const k of known.values()) {
    const all = k.base
    names.brands.add(all[0])
    const brand = TWO_WORDS.has(all.slice(0, 2).join(" ")) ? 2 : 1
    if (all.length <= brand) continue
    add(names.full, all.join(""), k)
    add(names.bare, all.slice(brand).join(""), k)
    let end = all.length
    while (end > brand + 1 && ENDINGS.has(all[end - 1])) end--
    if (end < all.length) late.push([names.full, all.slice(0, end).join(""), k], [names.bare, all.slice(brand, end).join(""), k])
  }
  // A shortened name never stands in for a model that is called just that.
  for (const [map, key, k] of late.filter(([map, key]) => !map.has(key))) add(map, key, k)
  return names
}

/** Headphones with noise cancelling are worn with it on; else as measured plainly, or over the air. */
function measured(k: Known): HeadphoneModel | null {
  const by = (re: RegExp) => k.models.find((m) => re.test(m.name))
  return by(/\(anc (on|mode)\)/i) ?? k.models.find((m) => !/\([^)]{3,}\)/.test(m.name)) ?? by(/wireless|bluetooth/i) ?? (k.models.length === 1 ? k.models[0] : null)
}

let read: { models: readonly HeadphoneModel[]; names: Names } | null = null

/**
 * Which model an output is, by its name. Only the very model counts: a name
 * that goes on ("Galaxy Buds2 Pro" when only "Galaxy Buds2" is known) is
 * another one, and a short name needs its brand beside it. A wrong correction
 * is worse than none.
 */
export function recognise(models: readonly HeadphoneModel[], out: Pick<OutputInfo, "name" | "kind" | "appleModel">): Recognised {
  const named = (name: string) => models.find((m) => m.name === name)
  if (out.appleModel) {
    const m = named(APPLE_MODELS[out.appleModel] ?? "")
    if (m) return { sure: m, ask: [] }
    // AirPods not measured yet: nothing to offer. (Beats go by their name.)
    if (/airpods/.test(fold(out.name))) return NOTHING
  }
  if (out.kind === "speakers") return NOTHING
  const airpods = AIRPODS.find(([re]) => re.test(words(out.name).join(" ")))
  if (airpods) return { sure: null, ask: airpods[1].flatMap((id) => named(APPLE_MODELS[id]) ?? []) }
  if (read?.models !== models) read = { models, names: namesOf(models) }
  const { full, bare, brands } = read.names
  const said = words(out.name)
  for (let n = said.length; n > 0; n--) {
    for (let i = 0; i + n <= said.length; i++) {
      const key = said.slice(i, i + n).join("")
      // After the model: nothing, or what belongs to the connection ("Stereo", Samsung's "1A2B").
      if (!said.slice(i + n).every((w, at) => AROUND.has(w) || (at === 0 && /^(?=.*[a-f])(?=.*\d)[0-9a-f]{4}$/.test(w)))) continue
      // Without its brand, a name has to be one no other maker would use, and not stand after another maker's.
      const own = (key.length >= 6 && said.slice(i, i + n).some((w) => /\d/.test(w) && /\p{L}/u.test(w))) || FAMILIES.test(key)
      const found = full.get(key) ?? (own && !(i > 0 && brands.has(said[i - 1])) ? bare.get(key) : undefined)
      if (!found) continue
      if (found.length > 1) return { sure: null, ask: found.flatMap((k) => measured(k) ?? []) }
      const m = measured(found[0])
      return m ? { sure: m, ask: [] } : { sure: null, ask: found[0].models }
    }
  }
  return NOTHING
}

// ── What to do when the music moves to an output ──────────────────────────

export interface KnownHeadphones {
  output: string
  /** Null: the listener took the correction off, or did not say which model it is. */
  headphone: Headphone | null
}

export interface HeadphoneSettings {
  enhance: boolean
  headphoneStage: boolean
  headphone: Headphone | null
  headphoneOutput: string | null
  headphonesKnown: KnownHeadphones[]
}

/** The same list with this output's entry put last (the ones met longest ago go first). */
export function remember(known: readonly KnownHeadphones[], output: string, headphone: Headphone | null): KnownHeadphones[] {
  return [...known.filter((k) => k.output !== output), { output, headphone }].slice(-12)
}

/** What is remembered once the output in use has this model; the one before keeps its own. */
function moved(s: HeadphoneSettings, output: string, headphone: Headphone | null): Partial<HeadphoneSettings> {
  const inUse = !!s.headphone || s.headphoneStage
  const before = inUse && s.headphoneOutput !== null ? remember(s.headphonesKnown, s.headphoneOutput, s.headphone) : s.headphonesKnown
  return { headphone, headphoneOutput: output, headphonesKnown: remember(before, output, headphone) }
}

/**
 * The listener says which model it is, while `out` plays. It is for that
 * output, except with "every device" chosen (it stays so), or while speakers
 * play and the headphones are away (it is for the headphones).
 */
export function chooseHeadphone(s: HeadphoneSettings, out: Pick<OutputInfo, "id" | "kind"> | null, headphone: Headphone): Partial<HeadphoneSettings> {
  const inUse = !!s.headphone || s.headphoneStage
  if (inUse && s.headphoneOutput === null) return { headphone }
  const output = inUse && (!out || out.kind === "speakers") ? s.headphoneOutput : (out?.id ?? null)
  return output === null ? { headphone, headphoneOutput: null } : moved(s, output, headphone)
}

/** The correction goes, and does not come back by itself on that output. */
export function removeHeadphone(s: HeadphoneSettings, playing: string | null): Partial<HeadphoneSettings> {
  const output = s.headphoneOutput ?? playing
  return { headphone: null, ...(output !== null && { headphonesKnown: remember(s.headphonesKnown, output, null) }) }
}

export interface HeadphoneStep {
  /** The settings to change; null: none. */
  patch: Partial<HeadphoneSettings> | null
  /** The model that came on by itself for the first time: worth a word. */
  found?: Headphone
  /** Which of these is it? Empty but there: headphones the name says too little about. */
  ask?: HeadphoneModel[]
}

/**
 * The music comes out of `out` now. Headphones met before get their own
 * correction back; new ones are looked up. Nothing happens with the
 * enhancement off, or while the listener wants the correction on every output.
 */
export function headphoneStep(s: HeadphoneSettings, out: OutputInfo, models: () => readonly HeadphoneModel[]): HeadphoneStep {
  const inUse = !!s.headphone || s.headphoneStage
  if (!s.enhance || (inUse && s.headphoneOutput === null) || (inUse && s.headphoneOutput === out.id)) return { patch: null }
  const met = s.headphonesKnown.find((k) => k.output === out.id)
  if (met) {
    if (!met.headphone && !s.headphoneStage) return { patch: null }
    return { patch: moved(s, out.id, met.headphone) }
  }
  if (out.kind === "speakers") return { patch: null }
  const { sure, ask } = recognise(models(), out)
  if (sure) {
    const headphone = readHeadphone(sure)
    return { patch: moved(s, out.id, headphone), found: headphone }
  }
  return ask.length ? { patch: { headphonesKnown: remember(s.headphonesKnown, out.id, null) }, ask } : { patch: null }
}
