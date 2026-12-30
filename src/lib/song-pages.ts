import { ipc } from "./ipc"

/**
 * Which pages of beatra.app a song has: its own and its artist's. The Discord
 * status links a title or an artist only to a page of their own; without one
 * they are plain text there (src-tauri/src/discord.rs).
 */
export interface SongPages {
  /** The catalogue id the links take (a song known by its video alone gets one here). */
  trackId: string | null
  song: boolean
  artist: boolean
}

const KEEP = 500
/** An answer that did not come is asked for again after this long. */
const RETRY_MS = 5 * 60_000
const NONE: SongPages = { trackId: null, song: false, artist: false }

const known = new Map<string, { pages: SongPages; again: number }>()
const asking = new Set<string>()

/**
 * The pages of a song, as far as they are known: none until the server has
 * answered, then `changed` is called if there are any.
 */
export function songPages(track: { trackId: string | null; videoId: string | null }, changed: () => void): SongPages {
  const id = track.trackId ?? track.videoId
  if (!id) return NONE
  const have = known.get(id)
  if (have && Date.now() < have.again) return have.pages
  if (!asking.has(id)) {
    asking.add(id)
    void ask(track).then((pages) => {
      asking.delete(id)
      known.delete(id)
      known.set(id, { pages: pages ?? NONE, again: pages ? Infinity : Date.now() + RETRY_MS })
      if (known.size > KEEP) known.delete(known.keys().next().value!)
      if (pages && (pages.song || pages.artist)) changed()
    })
  }
  return NONE
}

async function ask(track: { trackId: string | null; videoId: string | null }): Promise<SongPages | null> {
  const query: Record<string, string> = {}
  if (track.trackId) query.trackId = track.trackId
  if (track.videoId) query.videoId = track.videoId
  try {
    const { status, data } = await ipc.api("GET", "/api/desktop/v1/song/links", { query })
    if (status !== 200 || !data || typeof data !== "object") return null
    const d = data as Record<string, unknown>
    const trackId = typeof d.trackId === "string" ? d.trackId : null
    return { trackId, song: !!trackId && d.song === true, artist: !!trackId && d.artist === true }
  } catch {
    return null
  }
}
