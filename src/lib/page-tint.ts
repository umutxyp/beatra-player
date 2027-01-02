import { useEffect, useLayoutEffect, useState, type CSSProperties } from "react"
import { artworkAt, imageUrl } from "./format"
import { createStore, useStore } from "./store"
import { appearanceStore, coverLook, knownLook, type CoverLook } from "./theme"
import { DEFAULT_ACCENT, backdropAccent, presetHex, windowTint, type AccentPref, type Theme } from "./theme-core"

/**
 * The window in the colour of the page's cover: a playlist, an album, a mix,
 * an artist. The colours are custom properties on .shell (theme-core.ts
 * windowTint), which app.css puts in place of the greys everywhere but in Now
 * Playing and focus mode, which have the playing song's own.
 */

/** The page whose colour the window has, or is waiting for. */
let owner: object | null = null
let drawn: string[] = []
let settle = 0
/** The window has a page's colour now. */
const tinted = createStore(false)

/** A system set to more contrast keeps the plain greys. */
const plain = () => matchMedia("(prefers-contrast: more)").matches

/**
 * The accent beside a cover's colours: the cover's vivid one, unless the
 * listener chose an accent of their own in Settings, which stays.
 */
function accentFor(look: CoverLook, pref: AccentPref): string | null {
  return pref === DEFAULT_ACCENT || pref === "artwork" ? look.vivid ?? look.tone : presetHex(pref)
}

function draw(look: CoverLook | null | undefined, theme: Theme, accent: AccentPref) {
  const el = document.querySelector<HTMLElement>(".shell")
  if (!el) {
    // The window is gone with its colour (signed out): the next one starts without.
    drawn = []
    tinted.set(false)
    return
  }
  const vars = look?.tone ? windowTint(look.tone, accentFor(look, accent), theme) : {}
  // All of it at once: nothing in the window fades to its new colour behind the rest.
  el.classList.add("tinting")
  cancelAnimationFrame(settle)
  settle = requestAnimationFrame(() => (settle = requestAnimationFrame(() => el.classList.remove("tinting"))))
  for (const name of drawn) if (!(name in vars)) el.style.removeProperty(name)
  for (const [name, value] of Object.entries(vars)) el.style.setProperty(name, value)
  drawn = Object.keys(vars)
  if (drawn.length) el.dataset.tint = ""
  else delete el.dataset.tint
  tinted.set(drawn.length > 0)
}

/**
 * Gives the window the colour of this cover while the page is shown. `waiting`:
 * the page does not know its cover yet; the window then keeps the colour it
 * has, so going from one page to the next changes it once, not by way of grey.
 * A cover without colour leaves the greys.
 */
export function usePageTint(cover: string | null | undefined, waiting = false) {
  const theme = useStore(appearanceStore, (a) => a.theme)
  const accent = useStore(appearanceStore, (a) => a.accent)
  const url = artworkAt(imageUrl(cover), "sm")
  const hold = waiting && !url
  // Before the paint, so a page never shows first in another colour when its own is known.
  useLayoutEffect(() => {
    const me = {}
    owner = me
    if (url && !plain()) {
      const known = knownLook(url)
      if (known) draw(known, theme, accent)
      else void coverLook(url).then((look) => owner === me && draw(look, theme, accent))
    } else if (!hold) draw(null, theme, accent)
    return () => {
      if (owner !== me) return
      owner = null
      // The next page, if it has a colour too, has said so by then.
      queueMicrotask(() => owner || draw(null, theme, accent))
    }
  }, [url, hold, theme, accent])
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
 * The lyrics and the queue belong to the song that plays: beside a page without
 * a colour of its own (Home, Settings) their panel has the song's. Gives what
 * to put on the panel; nothing while the page's colour is on the whole window.
 */
export function useSongTint(cover: string | null | undefined): { style?: CSSProperties; "data-tint"?: "" } {
  const theme = useStore(appearanceStore, (a) => a.theme)
  const accent = useStore(appearanceStore, (a) => a.accent)
  const page = useStore(tinted)
  const look = useCoverLook(cover)
  if (page || !look?.tone || plain()) return {}
  return { style: windowTint(look.tone, accentFor(look, accent), theme) as CSSProperties, "data-tint": "" }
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
