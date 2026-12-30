import { beforeEach, test } from "node:test"
import assert from "node:assert/strict"
import { rust, until } from "./helpers/app.ts"

// Which songs the Discord status may link: asked once a song.

const { songPages } = await import("../src/lib/song-pages.ts")
const ID = "d558f590f0fb6b4ac349acd7"
let reply: { status: number; data: unknown } = { status: 200, data: {} }
rust.on("api_request", async () => reply)
const asked = () => rust.calls.filter((c) => c.cmd === "api_request")
const plain = { trackId: null, song: false, artist: false }

beforeEach(() => {
  rust.calls.length = 0
})

test("plain text until the server says there is a page, asked once", async () => {
  let told = 0
  reply = { status: 200, data: { trackId: ID, song: true, artist: false } }
  const song = { trackId: null, videoId: "aaaaaaaaaaa" }
  assert.deepEqual(songPages(song, () => told++), plain)
  assert.deepEqual(songPages(song, () => told++), plain)
  await until(() => told === 1, "the answer is told")
  assert.deepEqual(songPages(song, () => told++), { trackId: ID, song: true, artist: false })
  assert.equal(asked().length, 1)
  assert.deepEqual(asked()[0].args.query, { videoId: "aaaaaaaaaaa" })
})

test("no page, no answer, or nonsense: plain text, and nothing to tell", async () => {
  let told = 0
  const answers: [string, typeof reply][] = [
    ["bbbbbbbbbbb", { status: 200, data: { trackId: ID, song: false, artist: false } }],
    ["ccccccccccc", { status: 404, data: null }],
    ["ddddddddddd", { status: 200, data: { song: true, artist: true } }],
  ]
  for (const [i, [videoId, r]] of answers.entries()) {
    reply = r
    const song = { trackId: null, videoId }
    songPages(song, () => told++)
    await until(() => asked().length === i + 1, "asked")
    await new Promise((r) => setTimeout(r, 5))
    const got = songPages(song, () => told++)
    assert.ok(!got.song && !got.artist, videoId)
  }
  assert.equal(told, 0)
  assert.deepEqual(songPages({ trackId: null, videoId: null }, () => told++), plain)
})
