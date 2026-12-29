// Finding a setting by what is typed (ui/SettingsSearch.tsx), kept apart from
// the page so it can be tested on its own.
//
// A row is found by its own words, in the language of the app: its name, its
// explanation, its buttons, and the title of its section. Case, accents and
// the Turkish ı/i don't matter, nor do the letter variants of Arabic and
// Persian keyboards.

/** Letters that no Unicode decomposition reduces to the plain one people type. */
const PLAIN: Record<string, string> = {
  ı: "i", ł: "l", đ: "d", ð: "d", ø: "o", ß: "ss", æ: "ae", œ: "oe", þ: "th",
  "’": "'", "‘": "'",
  // Arabic and Persian: the same letter, from another keyboard.
  ي: "ی", ى: "ی", ك: "ک", ة: "ه",
}
/** Accents (Latin, Greek, Cyrillic), Arabic vowel marks and stretches, and what is not seen at all: joiners and soft hyphens. */
const DROPPED = /[\u0300-\u036f\u064b-\u065f\u0670\u0640\u00ad\u200b-\u200f\u2060]/g

/** One character as it is compared: small, without its accent. "" for one that doesn't count. */
function foldChar(ch: string): string {
  let out = ""
  for (const c of ch.normalize("NFKD").toLowerCase().normalize("NFKD").replace(DROPPED, "")) out += PLAIN[c] ?? c
  return out
}

/** The text as it is compared, and for each of its characters the place in the original it came from. */
function foldWithMap(text: string): { folded: string; from: number[]; to: number[] } {
  let folded = ""
  const from: number[] = []
  const to: number[] = []
  let at = 0
  for (const ch of text) {
    const f = foldChar(ch)
    for (let i = 0; i < f.length; i++) {
      from.push(at)
      to.push(at + ch.length)
    }
    folded += f
    at += ch.length
  }
  return { folded, from, to }
}

export function fold(text: string): string {
  let out = ""
  for (const ch of text) out += foldChar(ch)
  return out
}

/** The words typed, as they are compared. None: nothing is being looked for. */
export function searchWords(query: string): string[] {
  return [...new Set(fold(query).split(/\s+/).filter(Boolean))]
}

/** Written without spaces between words, or in syllables: one character already says a lot, wherever it stands. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u
const IN_WORD = /[\p{L}\p{N}]/u

/** The last letter of a Turkish word softens before an ending: "önbellek", but "önbelleği". (ç → c is an accent here already.) */
const SOFT: Record<string, string> = { k: "g", t: "d", p: "b" }

/** Where a word stands in a folded text. One or two letters count only where a word starts, or nearly every row would have them. */
function placesOf(folded: string, word: string): number[] {
  const anywhere = word.length > 2 || UNSPACED.test(word)
  const soft = word.length > 4 && SOFT[word[word.length - 1]]
  const out: number[] = []
  for (const w of soft ? [word, word.slice(0, -1) + soft] : [word]) {
    for (let i = folded.indexOf(w); i >= 0; i = folded.indexOf(w, i + w.length)) {
      if (anywhere || i === 0 || !IN_WORD.test(folded[i - 1])) out.push(i)
    }
  }
  return out
}

/** Whether a word starts with what was typed but for one slip: a letter wrong, missing, extra, or two swapped. */
function nearly(word: string, typed: string): boolean {
  let i = 0
  while (i < typed.length && typed[i] === word[i]) i++
  // The first letter is hardly ever the wrong one; with it free, unrelated words come up.
  if (i === 0) return false
  const rest = typed.slice(i)
  return (
    word.startsWith(rest.slice(1), i + 1) ||
    word.startsWith(rest, i + 1) ||
    word.startsWith(rest.slice(1), i) ||
    (rest.length > 1 && word.startsWith(rest[1] + rest[0] + rest.slice(2), i))
  )
}

/** Whether every word typed is somewhere in the text. `loose`: a longer word may have one slip in it. */
export function matches(text: string, words: string[], loose = false): boolean {
  const folded = fold(text)
  const inText = loose ? folded.split(/[^\p{L}\p{N}]+/u) : []
  return words.every((w) => placesOf(folded, w).length > 0 || (loose && w.length > 4 && inText.some((t) => nearly(t, w))))
}

/** The parts of the text to mark, as [start, end) in the original, in order and never overlapping. */
export function markRanges(text: string, words: string[]): [number, number][] {
  const { folded, from, to } = foldWithMap(text)
  const found = words
    .flatMap((w) => placesOf(folded, w).map((i): [number, number] => [from[i], to[i + w.length - 1]]))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out: [number, number][] = []
  for (const [start, end] of found) {
    const last = out[out.length - 1]
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  return out
}

export interface SearchRow {
  text: string
  /** Belongs to the row before it (the equalizer's bands, an account's token): found and shown together with it. */
  part?: boolean
}

/** Which rows of a section stay: a row and its parts are looked through, and kept, as one. */
export function rowsFound(title: string, rows: SearchRow[], words: string[], loose = false): boolean[] {
  const out: boolean[] = []
  for (let i = 0; i < rows.length; ) {
    let end = i + 1
    while (end < rows.length && rows[end].part) end++
    const hit = matches([title, ...rows.slice(i, end).map((r) => r.text)].join("\n"), words, loose)
    for (; i < end; i++) out.push(hit)
  }
  return out
}
