/** A YouTube video thumbnail's address, with the size in its file name. */
const YT_THUMB = /^(https:\/\/(?:i\d?\.ytimg\.com|img\.youtube\.com)\/vi(?:_webp)?\/[A-Za-z0-9_-]{11}\/)(mq|hq|sd|maxres)default(\.(?:jpg|webp))(\?.*)?$/

/**
 * The size of artwork to load for where it shows (YouTube's thumbnails come in
 * several; other covers are left as they are).
 *
 * - "lg", a big cover: mq (320px) is too soft; hq (480px) always exists, and
 *   sd (640px) or larger, when given, is already sharper and stays.
 * - "sm", a small square in a row or the player bar (at most some 60 px, so
 *   120 on a sharp screen): mq. It is 320×180 without the black bars hq has,
 *   and shows the same middle of the picture, from a third of the pixels: a
 *   list of songs holds a third of the image memory.
 */
export function artworkSize(url: string | null, size: "sm" | "lg"): string | null {
  if (!url) return null
  const m = YT_THUMB.exec(url)
  if (!m) return url
  const [, base, kind, ext, query = ""] = m
  if (size === "lg" && kind === "mq") return `${base}hqdefault${ext}${query}`
  // A signed address (?sqp=…) is for its own size only: left as it is.
  if (size === "sm" && kind !== "mq" && !query) return `${base}mqdefault${ext}`
  return url
}

/** A picture at Deezer (a cover, an artist's photo), which gives it in any size asked for. */
const DEEZER = /^(https:\/\/(?:e-cdns|cdn)-images\.dzcdn\.net\/images\/(cover|artist)\/[0-9a-f]{32}\/)\d{2,4}x\d{2,4}(-\d{6}-\d{2,3}-\d-\d\.jpg)$/
/** The same, by way of beatra.app, as the server hands it out: the address inside, in base64url. */
const BY_BEATRA = /^(https:\/\/(?:www\.)?beatra\.app\/images\/remote\/)([A-Za-z0-9_-]{20,600})(\.jpg)$/

/** A Deezer picture at 1400×1400, asked for the same way as the small one (by way of beatra.app, or directly). */
function deezerLarge(url: string, kind: "cover" | "artist"): string | null {
  const by = BY_BEATRA.exec(url)
  let inner = url
  if (by) {
    try {
      inner = atob(by[2].replace(/-/g, "+").replace(/_/g, "/"))
    } catch {
      return null
    }
  }
  const m = DEEZER.exec(inner)
  if (!m || m[2] !== kind) return null
  const large = `${m[1]}1400x1400${m[3]}`
  if (large === inner) return null
  return by ? by[1] + btoa(large).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") + by[3] : large
}

/**
 * The sharpest version of a cover, for the big one in Now Playing. YouTube's
 * is maxres (1280×720, no black bars), which not every video has, so the page
 * falls back to the usual one when it fails to load; Deezer's is 1400×1400.
 * Null when there is nothing sharper to try (other covers, signed addresses,
 * the largest already).
 */
export function artworkLargest(url: string | null): string | null {
  if (!url) return null
  const m = YT_THUMB.exec(url)
  if (!m) return deezerLarge(url, "cover")
  const [, base, kind, ext, query] = m
  if (query || kind === "maxres") return null
  return `${base}maxresdefault${ext}`
}

/**
 * An artist's photo large enough for the top of their page, across the whole
 * column. Null for any other picture, such as a song's cover standing in for a
 * photo.
 */
export function artistPhotoLarge(url: string | null | undefined): string | null {
  return url ? deezerLarge(url, "artist") : null
}
