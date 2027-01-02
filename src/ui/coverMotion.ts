import { useEffect, useRef, type RefObject } from "react"
import { GlowFollower, type Glow } from "../lib/beat-core"
import { meter } from "../player/player"
import { ipc } from "../lib/ipc"
import { appVisibility } from "../lib/visibility"
import { powerStore, watchFrame } from "../lib/power"
import { isScrolling, onScrolling } from "../lib/scrolling"
import type { Settings } from "../lib/types"

export type CoverMotion = Settings["coverMotion"]
/**
 * The big cover's looks: in its frame ("still"), without a frame, melting into
 * the backdrop ("glow", the default: the name is from when it was a framed
 * cover with a glow, and is what settings files hold), or as a record.
 */
export const COVER_MOTIONS: readonly CoverMotion[] = ["still", "glow", "vinyl"]

export function isCoverMotion(v: unknown): v is CoverMotion {
  return typeof v === "string" && (COVER_MOTIONS as readonly string[]).includes(v)
}

/** The system asks for less motion: the cover keeps still whatever was chosen. */
export function prefersLessMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
}

let meterOn = false
const meterUsers = new Set<object>()
/**
 * The native engine measures the bands, and reports quicker, only while a glow
 * is drawn, each as `user`: on while any wants it.
 */
export function wantMeter(user: object, on: boolean) {
  if (on) meterUsers.add(user)
  else meterUsers.delete(user)
  const want = meterUsers.size > 0
  if (want === meterOn) return
  meterOn = want
  void ipc.audioMeter(want).catch(() => {})
}

/** The glow is drawn this far apart at least (30 times a second, a little less so that no frame is missed by a hair). */
const FRAME_MS = 30

/**
 * The light in the cover's own colours behind the big cover in Now Playing:
 * where the frameless cover ("glow") melts into the backdrop, and around the
 * turning record ("vinyl"). On each frame the bands heard at that moment
 * (player.ts `meter`) go through a GlowFollower, and the result straight to the
 * elements' style, without React. The layers are blurred until no edge is left
 * (app.css): `near` close to the cover, `far` wide and faint (the record's).
 * They grow with how full the music is, over a second or so, and breathe a
 * little with the drums. The light stays quiet on purpose: seen, not looked at.
 *
 * The loop runs only while the view is open, the music plays and the window is
 * in view; it then eases the light back to rest and stops. It draws 30 times a
 * second at most: on light this soft more is not seen, and drawing it is what
 * Now Playing costs (a screen of 144 Hz drew it 144 times). While the listener
 * scrolls (the lyrics, the songs up next) it rests too, so every frame goes to
 * the scrolling, and it picks the music up again after. "still" runs nothing
 * here. `song`: another one is measured afresh.
 */
export function useCoverGlow(motion: CoverMotion, playing: boolean, song: string, near: RefObject<HTMLElement | null>, far: RefObject<HTMLElement | null>) {
  const follower = useRef(new GlowFollower())
  useEffect(() => follower.current.reset(), [song])
  useEffect(() => {
    if (motion === "still" || prefersLessMotion()) return
    const f = follower.current
    let frame = 0
    let last = performance.now()
    const canRun = () => playing && !appVisibility.hidden && !isScrolling()
    let running = canRun()

    const show = (el: HTMLElement | null, opacity: number, scale: number) => {
      if (!el) return
      el.style.opacity = opacity.toFixed(3)
      el.style.transform = `scale(${scale.toFixed(4)})`
    }
    // At rest these are the values of app.css (.art-glow).
    const draw = (g: Glow) => {
      show(near.current, 0.4 + g.body * 0.16 + g.kick * 0.12, 1 + g.body * 0.02 + g.kick * 0.02)
      show(far.current, 0.26 + g.body * 0.14 + g.kick * 0.07, 1 + g.body * 0.04 + g.kick * 0.03)
    }
    // The screen's own frames, for the watch on how the device copes: the cap is ours.
    let lastFrame = last
    const tick = (now: number) => {
      frame = 0
      if (running && powerStore.get() !== "lite") watchFrame(now - lastFrame)
      lastFrame = now
      const dt = now - last
      if (dt < FRAME_MS) {
        frame = requestAnimationFrame(tick)
        return
      }
      last = now
      const g = running ? f.step(meter.bands(performance.now()), dt) : f.decay(dt)
      draw(g)
      // On while playing; once stopped, only until the glow is back at rest.
      if (running || g.kick + g.body > 0) frame = requestAnimationFrame(tick)
    }
    const start = () => {
      if (!frame) {
        last = lastFrame = performance.now()
        frame = requestAnimationFrame(tick)
      }
    }
    // Out of view (minimized, hidden in the tray, another tab of the system):
    // no frames at all; back in view, it picks up where the music is.
    const onVisibility = () => {
      running = canRun()
      wantMeter(f, playing && !appVisibility.hidden)
      if (appVisibility.hidden) {
        cancelAnimationFrame(frame)
        frame = 0
      } else {
        start()
      }
    }
    // Scrolling: the glow eases to rest (the loop stops once it is there);
    // afterwards it goes on from the music as it is then.
    const offScrolling = onScrolling(() => {
      running = canRun()
      if (running) start()
    })
    appVisibility.addEventListener("visibilitychange", onVisibility)
    wantMeter(f, playing && !appVisibility.hidden)
    start()
    return () => {
      offScrolling()
      appVisibility.removeEventListener("visibilitychange", onVisibility)
      wantMeter(f, false)
      cancelAnimationFrame(frame)
    }
  }, [motion, playing, near, far])
}
