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
