import { test } from "node:test"
import assert from "node:assert/strict"
import { artistPhotoLarge, artworkLargest, artworkSize } from "../src/lib/artwork-core.ts"

const id = "dQw4w9WgXcQ"

test("a big cover gets YouTube's sharper thumbnail", () => {
  assert.equal(artworkSize(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`, "lg"), `https://i.ytimg.com/vi/${id}/hqdefault.jpg`)
  assert.equal(artworkSize(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`, "lg"), `https://i.ytimg.com/vi/${id}/hqdefault.jpg`)
  assert.equal(artworkSize(`https://i.ytimg.com/vi/${id}/sddefault.jpg`, "lg"), `https://i.ytimg.com/vi/${id}/sddefault.jpg`)
})

test("a small square in a row loads the smaller thumbnail", () => {
  assert.equal(artworkSize(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`, "sm"), `https://i.ytimg.com/vi/${id}/mqdefault.jpg`)
  assert.equal(artworkSize(`https://i.ytimg.com/vi/${id}/sddefault.jpg`, "sm"), `https://i.ytimg.com/vi/${id}/mqdefault.jpg`)
  assert.equal(artworkSize(`https://i.ytimg.com/vi_webp/${id}/maxresdefault.webp`, "sm"), `https://i.ytimg.com/vi_webp/${id}/mqdefault.webp`)
  assert.equal(artworkSize(`https://img.youtube.com/vi/${id}/hqdefault.jpg`, "sm"), `https://img.youtube.com/vi/${id}/mqdefault.jpg`)
  assert.equal(artworkSize(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`, "sm"), `https://i.ytimg.com/vi/${id}/mqdefault.jpg`)
})

test("other covers and signed thumbnails are left as they are", () => {
  const signed = `https://i.ytimg.com/vi/${id}/hqdefault.jpg?sqp=-oaymwE&rs=AOn4CL`
  assert.equal(artworkSize(signed, "sm"), signed)
  const music = "https://lh3.googleusercontent.com/abc=w120-h120-l90-rj"
  assert.equal(artworkSize(music, "sm"), music)
  assert.equal(artworkSize(music, "lg"), music)
  assert.equal(artworkSize("https://i.scdn.co/image/ab67616d0000b273", "sm"), "https://i.scdn.co/image/ab67616d0000b273")
  assert.equal(artworkSize(`https://i.ytimg.com/vi/${id}/hq720.jpg`, "sm"), `https://i.ytimg.com/vi/${id}/hq720.jpg`)
  assert.equal(artworkSize(null, "sm"), null)
})

test("the big cover in Now Playing tries YouTube's largest thumbnail first", () => {
  assert.equal(artworkLargest(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`), `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`)
  assert.equal(artworkLargest(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`), `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`)
  assert.equal(artworkLargest(`https://i.ytimg.com/vi_webp/${id}/sddefault.webp`), `https://i.ytimg.com/vi_webp/${id}/maxresdefault.webp`)
  // Nothing sharper to try: already the largest, a signed address, another cover, none.
  assert.equal(artworkLargest(`https://i.ytimg.com/vi/${id}/maxresdefault.jpg`), null)
  assert.equal(artworkLargest(`https://i.ytimg.com/vi/${id}/hqdefault.jpg?sqp=-oaymwE&rs=AOn4CL`), null)
  assert.equal(artworkLargest("https://lh3.googleusercontent.com/abc=w120-h120-l90-rj"), null)
  assert.equal(artworkLargest(null), null)
})

test("a Deezer picture is asked for large, the same way as the small one", () => {
  const id = "0123456789abcdef0123456789abcdef"
  const at = (kind: string, size: number) => `https://cdn-images.dzcdn.net/images/${kind}/${id}/${size}x${size}-000000-80-0-0.jpg`
  const by = (url: string) => `https://beatra.app/images/remote/${Buffer.from(url).toString("base64url")}.jpg`
  assert.equal(artworkLargest(at("cover", 400)), at("cover", 1400))
  assert.equal(artworkLargest(by(at("cover", 400))), by(at("cover", 1400)))
  assert.equal(artistPhotoLarge(at("artist", 500)), at("artist", 1400))
  assert.equal(artistPhotoLarge(by(at("artist", 400))), by(at("artist", 1400)))
  // Each only its own kind: a song's cover is not an artist's photo.
  assert.equal(artistPhotoLarge(at("cover", 400)), null)
  assert.equal(artworkLargest(at("artist", 400)), null)
  // Large already, another picture by way of beatra.app, not an address at all.
  assert.equal(artworkLargest(at("cover", 1400)), null)
  assert.equal(artworkLargest(by("https://i.scdn.co/image/ab67616d0000b273")), null)
  assert.equal(artworkLargest("https://beatra.app/images/remote/%%%.jpg"), null)
  assert.equal(artistPhotoLarge("https://example.com/images/artist/x/400x400-000000-80-0-0.jpg"), null)
  assert.equal(artistPhotoLarge(null), null)
})
