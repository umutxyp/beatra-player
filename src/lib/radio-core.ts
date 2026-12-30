/** What the radio needs to know of a queue entry: whether the radio picked it, or the listener did. */
export interface Seedable {
  radio?: boolean
}

/** The server takes this many. */
const MAX_SEEDS = 20
/** How far back every song counts; further back only the listener's own choices do. */
const RECENT = 6

/**
 * The songs the radio goes on from, the one playing first: what the listener
 * chose and still waits in the queue, then what played, newest first. The
 * listener's choices are kept from the whole queue: after two hours of radio
 * they are still what it was started from. The last few picks go along too, so
 * the server knows which artists just played; it does not follow them.
 */
export function radioSeeds<T extends Seedable>(queue: readonly T[], index: number, skip: (track: T) => boolean): T[] {
  const current = queue[index]
  if (!current) return []
  const waiting = queue.slice(index + 1).filter((x) => !x.radio)
  const heard = queue.slice(0, index).filter((x, i) => !x.radio || i >= index - RECENT)
  return [current, ...waiting.slice(0, 3), ...heard.reverse()].filter((x) => !skip(x)).slice(0, MAX_SEEDS)
}
