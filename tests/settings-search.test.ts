import { test } from "node:test"
import assert from "node:assert/strict"
import { fold, markRanges, matches, rowsFound, searchWords } from "../src/lib/settings-search-core.ts"

const finds = (text: string, query: string) => matches(text, searchWords(query))

test("nothing typed is nothing looked for", () => {
  assert.deepEqual(searchWords(""), [])
  assert.deepEqual(searchWords("  \u200b "), [])
  assert.deepEqual(searchWords(" Disk  disk CACHE "), ["disk", "cache"])
})

test("case, accents and the Turkish ı/i don't matter, either way", () => {
  assert.ok(finds("Çevrimdışı önbellek", "cevrimdisi"))
  assert.ok(finds("Sınır", "SINIR"))
  assert.ok(finds("BİLDİRİMLER", "bildirim"))
  assert.ok(finds("Ses seviyesini eşitle", "eşitle"))
  assert.ok(finds("Égaliseur", "egal"))
  assert.ok(finds("Głośność", "glosnosc"))
  assert.ok(finds("Größe", "grosse"))
  assert.ok(finds("Đăng xuất", "dang xuat"))
})

test("Arabic and Persian: marks, joiners and keyboard variants are the same", () => {
  assert.ok(finds("جست‌وجو در تنظیمات", "جستوجو"))
  assert.ok(finds("موسيقى", "موسیقی"))
  assert.ok(finds("الإعدادات", "الاعدادات"))
})

test("languages without spaces are found by one character, Korean while a syllable is typed", () => {
  assert.ok(finds("音量を揃える", "量"))
  assert.ok(finds("การแจ้งเตือน", "แจ้ง"))
  assert.ok(finds("알림", "알리"))
})

test("one or two letters count at the start of a word only", () => {
  assert.ok(finds("Equalizer", "eq"))
  assert.ok(!finds("Sequence", "eq"))
  assert.ok(finds("Close to tray", "tr"))
  assert.ok(finds("Autoplay", "play"))
})

test("every word has to be there, in any order", () => {
  assert.ok(finds("Clear the offline cache", "cache clear"))
  assert.ok(!finds("Clear the offline cache", "cache theme"))
})

test("signs in what is typed are only signs", () => {
  assert.ok(!finds("Language", ".*"))
  assert.ok(finds("Last.fm", "last.fm"))
  assert.ok(!finds("Lastxfm", "last.fm"))
})

test("a row stays with its parts, and a section's title brings all of it", () => {
  const rows = [{ text: "Output" }, { text: "Equalizer" }, { text: "Preset", part: true }, { text: "Effects" }]
  assert.deepEqual(rowsFound("Audio", rows, searchWords("preset")), [false, true, true, false])
  assert.deepEqual(rowsFound("Audio", rows, searchWords("equalizer")), [false, true, true, false])
  assert.deepEqual(rowsFound("Audio", rows, searchWords("audio")), [true, true, true, true])
  assert.deepEqual(rowsFound("Audio", rows, searchWords("audio effects")), [false, false, false, true])
  assert.deepEqual(rowsFound("Audio", [], searchWords("audio")), [])
})

test("the marks stand on the original text", () => {
  const cut = (text: string, q: string) => markRanges(text, searchWords(q)).map(([a, b]) => text.slice(a, b))
  assert.deepEqual(cut("Çevrimdışı ÖNBELLEK", "onbellek disi"), ["dışı", "ÖNBELLEK"])
  assert.deepEqual(cut("İstanbul 🎧 Işık", "isik"), ["Işık"])
  assert.deepEqual(cut("Größe", "gross"), ["Größ"])
  assert.deepEqual(cut("Equalizer", "equal qualizer"), ["Equalizer"])
  assert.deepEqual(cut("Equalizer", "theme"), [])
})

test("folding twice changes nothing", () => {
  for (const s of ["İIıi", "Größe ŒUVRE", "الإعدادات", "알림", "ﬁle", "Ａｕｄｉｏ"]) assert.equal(fold(fold(s)), fold(s))
})

test("a Turkish ending that softens the word doesn't hide it", () => {
  assert.ok(finds("Önbelleği temizle", "önbellek"))
  assert.deepEqual(markRanges("Kitaplığın", searchWords("kitaplık")), [[0, 8]])
})

test("one slip is forgiven when asked to, in longer words, and only one", () => {
  const near = (text: string, q: string) => matches(text, searchWords(q), true)
  assert.ok(!finds("Ekolayzır", "ekolayzer"))
  for (const q of ["ekolayzer", "ekolyzir", "ekollayzir", "ekoalyzir", "ekolayzirr"]) assert.ok(near("Ekolayzır", q), q)
  assert.ok(near("Clear cache", "clera"))
  assert.ok(!near("Ekolayzır", "ekulayzer"))
  assert.ok(!near("Theme", "thme"), "short words have to be right")
  assert.ok(!near("Language", "sanguage"))
})
