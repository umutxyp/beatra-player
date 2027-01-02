/**
 * What a press on song `i` of `tracks` puts in the queue.
 *
 * `single`: the songs on the screen are not a list to listen to but ways to
 * find one (search results, a shelf of suggestions). Only the song pressed
 * plays, and the radio goes on with its artist and the ones close to it: the
 * results after it share a word of their titles, nothing more. Except for the
 * listener's own files, which the radio is never told about: there the rest of
 * what is shown plays on.
 *
 * `whole`: what is shown is a part of this list (a playlist with a filter
 * typed in). The song plays where it stands in it, and the list goes on from there.
 */
export function queueFor<T>(tracks: readonly T[], i: number, opts: { single?: boolean; whole?: readonly T[]; isLocal: (t: T) => boolean }): { tracks: T[]; index: number } {
  const track = tracks[i]
  if (opts.single && track && !opts.isLocal(track)) return { tracks: [track], index: 0 }
  const at = opts.whole && track ? opts.whole.indexOf(track) : -1
  return at >= 0 ? { tracks: opts.whole!.slice(), index: at } : { tracks: tracks.slice(), index: i }
}
