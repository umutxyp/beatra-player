import { useEffect, useRef, type RefObject } from "react"
import { GlowFollower, type Glow } from "../lib/beat-core"
import { meter } from "../player/player"
import { ipc } from "../lib/ipc"
import { appVisibility } from "../lib/visibility"
import { powerStore, watchFrame } from "../lib/power"
import { isScrolling, onScrolling } from "../lib/scrolling"
import type { Settings } from "../lib/types"

export type CoverMotion = Settings["coverMotion"]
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

/**
 * The big cover's glow in Now Playing: on each frame the bands heard at that
 * moment (player.ts `meter`) go through a GlowFollower, and the result straight
 * to the elements' style, without React. Two layers behind the cover, both the
 * cover's own colours, blurred (app.css):
 * - `halo`, wide and soft: swells on the kick, wider and stronger the fuller
 *   the music is, and turns slowly, so its colours wander;
 * - `rim`, close to the edge: lights up with the kick and glints with the
 *   hi-hats.
 *
 * The loop runs only while the view is open, the music plays and the window is
 * in view; it then eases the glow back to rest and stops. While the listener
 * scrolls (the lyrics, the songs up next) it rests too, so every frame goes to
 * the scrolling, and it picks the music up again after. "still" and "vinyl" (a
 * CSS animation) run nothing here. `song`: another one is measured afresh.
 */
export function useCoverGlow(motion: CoverMotion, playing: boolean, song: string, halo: RefObject<HTMLElement | null>, rim: RefObject<HTMLElement | null>) {
  const follower = useRef(new GlowFollower())
  useEffect(() => follower.current.reset(), [song])
  useEffect(() => {
    if (motion !== "glow" || prefersLessMotion()) return
    const f = follower.current
    let frame = 0
    let last = performance.now()
    let turn = 0
    const canRun = () => playing && !appVisibility.hidden && !isScrolling()
    let running = canRun()

    const draw = (g: Glow) => {
      if (halo.current) {
        halo.current.style.opacity = (0.24 + g.body * 0.42 + g.kick * 0.34).toFixed(3)
        halo.current.style.transform = `scale(${(0.95 + g.body * 0.12 + g.kick * 0.1).toFixed(4)}) rotate(${turn.toFixed(2)}deg)`
      }
      if (rim.current) {
        rim.current.style.opacity = Math.min(1, g.body * 0.26 + g.kick * 0.58 + g.air * 0.26).toFixed(3)
        rim.current.style.transform = `scale(${(0.985 + g.kick * 0.03 + g.air * 0.008).toFixed(4)})`
      }
    }
    // A modest device draws the glow at 30 frames a second.
    const minDt = powerStore.get() === "lite" ? 30 : 0
    const tick = (now: number) => {
      frame = 0
      const dt = now - last
      if (dt < minDt) {
        frame = requestAnimationFrame(tick)
        return
      }
      last = now
      if (running && !minDt) watchFrame(dt)
      const g = running ? f.step(meter.bands(performance.now()), dt) : f.decay(dt)
      turn = (turn + (Math.min(dt, 250) / 1000) * (2 + g.body * 7)) % 360
      draw(g)
      // On while playing; once stopped, only until the glow is back at rest.
      if (running || g.kick + g.body + g.air > 0) frame = requestAnimationFrame(tick)
    }
    const start = () => {
      if (!frame) {
        last = performance.now()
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
  }, [motion, playing, halo, rim])
}
