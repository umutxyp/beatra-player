import { useEffect, useLayoutEffect, useState } from "react"
import { artworkAt, imageUrl } from "./format"
import { powerStore } from "./power"
import { useStore } from "./store"
import { appearanceStore, coverLook, knownLook, type CoverLook } from "./theme"
import { DEFAULT_ACCENT, backdropAccent, blendTint, plainTint, presetHex, windowTint, type AccentPref, type Theme } from "./theme-core"

/**
 * The whole window in one colour: that of the page's cover (a playlist, an
 * album, a mix, an artist) or, on a page without one (Home, Search, the
 * library), a softer shade of the playing song's. The colours are custom
 * properties on .shell (theme-core.ts windowTint), which app.css puts in place
 * of the greys everywhere, menus, sheets and notices too, but in Now Playing
 * and focus mode, which have the song's own. While Now Playing covers the
 * window, what opens over it has the song's full colour.
 */

/** The page shown, if it asked for a colour: none (undefined) while its cover is not known yet. */
let page: { look: CoverLook | null | undefined } | null = null
/** The playing song's look. */
let song: CoverLook | null = null
/** Now Playing covers the window. */
let over = false

type Tint = Record<string, string>
let drawn: Tint | null = null
/** What `drawn` is, or glides to: the same again changes nothing. */
let goal = ""
/** Who gave the colour on screen, and the theme it was made for. */
let by: { who: "page" | "song" | "over"; theme: Theme } | null = null
let glide = 0
let settle = 0

const GLIDE_MS = 600

/** A system set to more contrast keeps the plain greys. */
const plain = () => matchMedia("(prefers-contrast: more)").matches
const still = () => document.hidden || powerStore.get() === "lite" || matchMedia("(prefers-reduced-motion: reduce)").matches

/**
 * The accent beside a cover's colours: the cover's vivid one, unless the
 * listener chose an accent of their own in Settings, which stays.
 */
function accentFor(look: CoverLook, pref: AccentPref): string | null {
  return pref === DEFAULT_ACCENT || pref === "artwork" ? look.vivid ?? look.tone : presetHex(pref)
}

function put(el: HTMLElement, tint: Tint | null) {
  for (const name of Object.keys(drawn ?? {})) if (!tint || !(name in tint)) el.style.removeProperty(name)
  for (const [name, value] of Object.entries(tint ?? {})) if (drawn?.[name] !== value) el.style.setProperty(name, value)
  drawn = tint
  if (tint) el.dataset.tint = by?.who === "song" ? "song" : "page"
  else delete el.dataset.tint
}

/** Draws what the page, the song and Now Playing come to. */
function draw() {
  const el = document.querySelector<HTMLElement>(".shell")
  if (!el) {
    // The window is gone with its colour (signed out): the next one starts without.
    cancelAnimationFrame(glide)
    drawn = null
    by = null
    goal = ""
    return
  }
  // The page does not know its cover yet: the window keeps the colour it has,
  // so going from one page to the next changes it once, not by way of another.
  if (!over && page && page.look === undefined) return
  const { theme, accent } = appearanceStore.get()
  const own = !over && page?.look?.tone ? page.look : null
  const look = plain() ? null : own ?? (song?.tone ? song : null)
  const next = look?.tone ? windowTint(look.tone, accentFor(look, accent), theme, !own && !over) : null
  const who = over ? "over" : own ? "page" : "song"
  const key = JSON.stringify([next, who])
  if (key === goal) return
  goal = key
  cancelAnimationFrame(glide)
  cancelAnimationFrame(settle)
  // The song changed under the same page: its colour comes in gently. Another
  // page, or Now Playing over it, has its colour at once, as all of it is new.
  const gentle = who === "song" && (!by || (by.who === "song" && by.theme === theme)) && !still()
  by = { who, theme }
  // Nothing in the window fades to its new colour behind the rest.
  el.classList.add("tinting")
  const done = () => (settle = requestAnimationFrame(() => (settle = requestAnimationFrame(() => el.classList.remove("tinting")))))
  if (!gentle) {
    put(el, next)
    done()
    return
  }
  const greys = plainTint(theme, presetHex(accent))
  const from = drawn ?? greys
  const start = performance.now()
  let last = 0
  const step = (now: number) => {
    const t = Math.min(1, (now - start) / GLIDE_MS)
    // Each step colours the whole window anew: thirty a second are plenty.
    if (t < 1 && now - last < 30) return void (glide = requestAnimationFrame(step))
    last = now
    put(el, t < 1 ? blendTint(from, next ?? greys, t * t * (3 - 2 * t)) : next)
    if (t < 1) glide = requestAnimationFrame(step)
    else done()
  }
  glide = requestAnimationFrame(step)
}

/**
 * Gives the window the colour of this cover while the page is shown. `waiting`:
 * the page does not know its cover yet. A cover without colour leaves the
 * window to the song's.
 */
export function usePageTint(cover: string | null | undefined, waiting = false) {
  const url = artworkAt(imageUrl(cover), "sm")
  const hold = waiting && !url
  // Before the paint, so a page never shows first in another colour when its own is known.
  useLayoutEffect(() => {
    const me: NonNullable<typeof page> = { look: url ? knownLook(url) : hold ? undefined : null }
    page = me
    draw()
    if (url && !me.look) {
      void coverLook(url).then((look) => {
        me.look = look
        if (page === me) draw()
      })
    }
    return () => {
      if (page !== me) return
      page = null
      // The next page, if it has a colour too, has said so by then.
      queueMicrotask(() => page || draw())
    }
  }, [url, hold])
}

/** The playing song's cover, for the pages without a colour of their own. Once, by the window. */
export function useWindowTint(cover: string | null | undefined) {
  const url = artworkAt(imageUrl(cover), "sm")
  const theme = useStore(appearanceStore, (a) => a.theme)
  const accent = useStore(appearanceStore, (a) => a.accent)
  useLayoutEffect(() => {
    let on = true
    const has = (look: CoverLook | null) => {
      if (!on) return
      song = look
      draw()
    }
    const known = url ? knownLook(url) : null
    // Until it is known, the window keeps the last one's.
    if (known !== undefined) has(known)
    else void coverLook(url!).then(has)
    return () => {
      on = false
    }
  }, [url])
  useLayoutEffect(draw, [theme, accent])
}

/** What opens over Now Playing has the song's colour, once it covers the window. */
export function useTintOver(on: boolean) {
  useLayoutEffect(() => {
    if (!on) return
    over = true
    draw()
    return () => {
      over = false
      draw()
    }
  }, [on])
}

/** A cover's look, once known. While another one's is worked out, null. */
export function useCoverLook(cover: string | null | undefined): CoverLook | null {
  const url = artworkAt(imageUrl(cover), "sm")
  const [got, setGot] = useState<{ url: string; look: CoverLook } | null>(null)
  useEffect(() => {
    if (!url || knownLook(url)) return
    let on = true
    void coverLook(url).then((look) => on && look && setGot({ url, look }))
    return () => {
      on = false
    }
  }, [url])
  if (!url) return null
  return knownLook(url) ?? (got?.url === url ? got.look : null)
}

/**
 * Now Playing and the player bar under it, in the song's own accent while
 * `on`: --song-accent… and data-song on .shell, which app.css puts in place of
 * the accent there.
 */
export function useSongAccent(look: CoverLook | null, on: boolean) {
  const pref = useStore(appearanceStore, (a) => a.accent)
  const hex = on && look && !plain() ? accentFor(look, pref) : null
  useLayoutEffect(() => {
    const el = document.querySelector<HTMLElement>(".shell")
    if (!hex || !el) return
    const vars = Object.entries(backdropAccent(hex)).map(([name, value]) => [name.replace("--", "--song-"), value])
    for (const [name, value] of vars) el.style.setProperty(name, value)
    el.dataset.song = ""
    return () => {
      for (const [name] of vars) el.style.removeProperty(name)
      delete el.dataset.song
    }
  }, [hex])
}
