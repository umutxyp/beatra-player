import { useEffect, useRef, useState, type CSSProperties } from "react"
import type { Track } from "../lib/types"
import { useStore } from "../lib/store"
import { useT } from "../lib/i18n"
import { artworkAt, cachedImage, trackKey } from "../lib/format"
import { playerStore, like, jumpTo } from "../player/player"
import { setNowPlaying, uiStore, menuStore, openTrackMenu } from "./ui"
import { ContextLink, LyricsView } from "./Panels"
import { Art, usePresence } from "./common"
import { NOW_PLAYING_MS } from "./motion"
import { ArtistLink } from "./Cards"
import { Close, Focus, Heart, More, Radio, Sparkle } from "./icons"
import { focusStore, openFocusMode } from "./FocusMode"
import { featuresStore } from "../analysis/features"
import { KEY_NAMES } from "../analysis/analyze"
import { fill } from "../lib/i18n"
import { artworkLargest } from "../lib/artwork-core"
import { useCoverLook, useSongAccent, useTintOver } from "../lib/page-tint"
import { BACKDROP_DEFAULT } from "../lib/theme-core"
import { settingsStore, toast, updateSettings } from "../lib/app"
import { COVER_MOTIONS, isCoverMotion, useCoverGlow, type CoverMotion } from "./coverMotion"

/**
 * Full-window now playing: the cover over its own blurred colours, the lyrics
 * alongside. "glow" is the cover without a frame, filling its half of the
 * window to the edges and melting into those colours (MeltCover); "still" and
 * "vinyl" are the framed cover and the record (BigCover).
 */
export function NowPlaying() {
  const t = useT()
  const open = useStore(uiStore, (s) => s.nowPlaying)
  // Each part on its own: the view does not redraw as the volume or the download moves.
  const index = useStore(playerStore, (s) => s.index)
  const track = useStore(playerStore, (s) => (s.index >= 0 ? s.queue[s.index] ?? null : null))
  const context = useStore(playerStore, (s) => s.context)
  const liked = useStore(playerStore, (s) => {
    const id = s.index >= 0 ? s.queue[s.index]?.videoId : undefined
    return !!(id && s.liked[id])
  })
  const features = useStore(featuresStore, (all) => (track?.videoId ? all[track.videoId] ?? null : null))
  const motionPref = useStore(settingsStore, (st) => st?.coverMotion)
  const motion: CoverMotion = isCoverMotion(motionPref) ? motionPref : "glow"

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      // A menu over it (the sleep timer's) closes on its own Escape first.
      // A dialog over it closes alone.
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector("[role=dialog][aria-modal=true]")) setNowPlaying(false)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open])

  const { mounted, shown } = usePresence(open && !!track, NOW_PLAYING_MS)
  const [tab, setTab] = useState<"lyrics" | "next">("lyrics")
  // Left and right move between the two tabs, as in any tab list.
  const tabKeys = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
    e.preventDefault()
    const next = tab === "lyrics" ? "next" : "lyrics"
    setTab(next)
    document.getElementById(next === "lyrics" ? "now-tab-lyrics" : "now-tab-next")?.focus()
  }

  // The focus goes to the close button once the view is in the page, and
  // back to what had it (the cover in the player bar) when it closes, unless
  // it has moved on elsewhere meanwhile.
  const view = useRef<HTMLElement>(null)
  const closeBtn = useRef<HTMLButtonElement>(null)
  const visible = open && mounted
  useEffect(() => {
    if (!visible) return
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeBtn.current?.focus({ preventScroll: true })
    return () => {
      const now = document.activeElement
      const lost = !now || now === document.body || !!view.current?.contains(now)
      if (lost && before?.isConnected && !view.current?.contains(before)) before.focus({ preventScroll: true })
    }
  }, [visible])
  const look = useCoverLook(mounted ? track?.artwork : null)
  useSongAccent(look, mounted)
  // From when it covers the window until it starts to leave.
  const [whole, setWhole] = useState(false)
  useEffect(() => {
    if (!shown) return
    const timer = window.setTimeout(() => setWhole(true), NOW_PLAYING_MS)
    return () => {
      clearTimeout(timer)
      setWhole(false)
    }
  }, [shown])
  useTintOver(whole && open && !!track)
  if (!mounted || !track) return null
  const art = artworkAt(track.artwork, "lg")
  const motionNames: Record<CoverMotion, string> = { still: t.coverMotionStill, glow: t.coverMotionGlow, vinyl: t.coverMotionVinyl }
  const nextMotion = COVER_MOTIONS[(COVER_MOTIONS.indexOf(motion) + 1) % COVER_MOTIONS.length]
  return (
    <section ref={view} className={`now-view ${motion === "glow" ? "melt" : ""} ${shown ? "open" : ""}`} aria-hidden={!open} aria-label={t.nowPlaying}>
      <Backdrop art={art} light={look?.light} />
      {motion === "glow" && <MeltCover key={trackKey(track)} track={track} art={art} light={look?.light} />}
      {/* The window can still be moved by its top edge, as everywhere else. */}
      <div className="now-drag" data-tauri-drag-region />
      {context && (
        <div className="now-from">
          <span>{t.playingFrom}</span>
          <ContextLink context={context} />
        </div>
      )}
      {/* Plainly in view at the top corner (Escape, Back and the cover in the player bar close it too). */}
      <button ref={closeBtn} className="close-now" aria-label={t.close} title={t.close} onClick={() => setNowPlaying(false)}>
        <Close size={18} />
      </button>
      <div className="left">
        {motion !== "glow" && <BigCover track={track} art={art} motion={motion} />}
        <div className="info" onContextMenu={(e) => openTrackMenu(e, track, `now:${index}`)}>
          <div className="t">
            <h2 title={track.title}>{track.title}</h2>
            <p>
              <ArtistLink
                line={track.artist}
                className="on-dark"
              />
            </p>
            {features && (
              <div className="features" title={t.featuresTip}>
                <span>{Math.round(features.bpm)} BPM</span>
                {features.keyConfidence >= 0.25 && (
                  <>
                    <span>{fill(features.mode === "major" ? t.keyMajor : t.keyMinor, { key: KEY_NAMES[features.key] })}</span>
                    <span>{features.camelot}</span>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="actions">
            <button className={`icon-btn ${liked ? "on" : ""}`} aria-label={liked ? t.liked : t.like} title={`${liked ? t.liked : t.like} (L)`} aria-keyshortcuts="L" aria-pressed={liked} onClick={() => void like()} hidden={!!track?.localId}>
              <Heart size={22} filled={liked} />
            </button>
            {/* The cover's motion, one click to the next (Settings → Appearance has them all). */}
            <button
              className={`icon-btn ${motion === "still" ? "" : "on"}`}
              aria-label={fill(t.coverMotionNow, { motion: motionNames[motion] })}
              title={fill(t.coverMotionNow, { motion: motionNames[motion] })}
              onClick={() => {
                void updateSettings({ coverMotion: nextMotion })
                toast(fill(t.coverMotionNow, { motion: motionNames[nextMotion] }))
              }}
            >
              <Sparkle size={20} />
            </button>
            {/* Focus mode: this, full screen, with a large clock (ui/FocusMode.tsx). */}
            <button className="icon-btn" aria-label={t.focusMode} title={`${t.focusMode} (F)`} aria-keyshortcuts="F" onClick={openFocusMode}>
              <Focus size={21} />
            </button>
            <MoreButton track={track} menuKey={`now:${index}`} size={22} />
          </div>
        </div>
      </div>
      <div className="right">
        <div className="now-tabs" role="tablist" aria-label={t.nowPlaying}>
          <button type="button" role="tab" id="now-tab-lyrics" aria-controls="now-pane" aria-selected={tab === "lyrics"} className={tab === "lyrics" ? "on" : ""} onClick={() => setTab("lyrics")} onKeyDown={tabKeys}>
            {t.lyrics}
          </button>
          <button type="button" role="tab" id="now-tab-next" aria-controls="now-pane" aria-selected={tab === "next"} className={tab === "next" ? "on" : ""} onClick={() => setTab("next")} onKeyDown={tabKeys}>
            {t.upNext}
          </button>
        </div>
        {/* Keyed: the other tab starts at its top, not where this one was scrolled to. */}
        <div key={tab} className="now-pane scroll" id="now-pane" role="tabpanel" aria-labelledby={tab === "lyrics" ? "now-tab-lyrics" : "now-tab-next"}>
          {tab === "lyrics" ? <LyricsView /> : <UpNext />}
        </div>
      </div>
    </section>
  )
}

/**
 * Behind everything: the cover, blurred (app.css), as bright as white words on
 * it allow (theme-core.ts backdropLight). The next song's fades in over it.
 */
function Backdrop({ art, light }: { art: string | null; light: number | undefined }) {
  // The one on top, and the one before it while the new one fades in.
  const [{ top, under }, setLayers] = useState<{ top: Layer | null; under: Layer | null }>(() => ({ top: art && light !== undefined ? { art, light, n: 0 } : null, under: null }))
  const count = useRef(0)
  useEffect(() => {
    if (!art) return setLayers({ top: null, under: null })
    const show = (light: number) => {
      const n = ++count.current
      setLayers((s) => (s.top?.art === art ? { ...s, top: { ...s.top, light } } : { top: { art, light, n }, under: s.top }))
    }
    if (light !== undefined) return show(light)
    // A cover that cannot be read, or is slow to come, gets the brightness that suits any.
    const timer = window.setTimeout(() => show(BACKDROP_DEFAULT), 700)
    return () => clearTimeout(timer)
  }, [art, light])
  // By the clock, not the animation's end: that never comes where motion is off.
  const shown = top?.n
  useEffect(() => {
    const timer = window.setTimeout(() => setLayers((s) => (s.under ? { ...s, under: null } : s)), 800)
    return () => clearTimeout(timer)
  }, [shown])
  return (
    <div className="bg">
      {[under, top].map(
        (l) =>
          l && (
            // The view itself fades in over the first one.
            <img key={l.n} className={l === top && l.n ? "in" : undefined} style={{ "--light": l.light } as CSSProperties} src={cachedImage(l.art) ?? l.art} alt="" referrerPolicy="no-referrer" />
          ),
      )}
    </div>
  )
}

/** A cover as the backdrop: its address, how bright it may be, and which one it is since the view opened. */
interface Layer {
  art: string
  light: number
  n: number
}

/**
 * A cover's picture, filling whatever holds it, with the sharpest version there
 * is laid over the usual one once it has loaded. `onSharp` says when that is.
 */
function CoverPicture({ art, name, onSharp }: { art: string | null; name: string; onSharp?: (src: string | null) => void }) {
  const sharp = artworkLargest(art)
  // The sharper picture's state: loading, shown, or not there (then never asked
  // again for this song). Kept with its address, not reset by an effect: one in
  // the image cache can be there before the effect would run, and stayed hidden.
  const [done, setDone] = useState<{ src: string; state: "ready" | "none" } | null>(null)
  const state = done?.src === sharp ? done?.state : "loading"
  useEffect(() => onSharp?.(state === "ready" ? sharp : null), [state, sharp, onSharp])
  return (
    <>
      <Art className="big-art" src={art} name={name} />
      {sharp && state !== "none" && (
        <img
          className={`big-art-sharp ${state === "ready" ? "ready" : ""}`}
          src={cachedImage(sharp) ?? sharp}
          alt=""
          referrerPolicy="no-referrer"
          draggable={false}
          decoding="async"
          // YouTube answers a missing one with a 120×90 grey stand-in (outside the app's image cache).
          onLoad={(e) => setDone({ src: sharp, state: e.currentTarget.naturalWidth > 120 ? "ready" : "none" })}
          onError={() => setDone({ src: sharp, state: "none" })}
        />
      )}
    </>
  )
}

/** The music plays and this is seen: under focus mode, which covers it, the light and the record rest. */
function usePlayingInView() {
  const playing = useStore(playerStore, (s) => s.playing)
  const focus = useStore(focusStore)
  return playing && !focus
}

/**
 * The cover without a frame: it fills its half of the window to the edges and
 * melts into the backdrop towards the lyrics and the title (two masks, one in
 * the other: app.css). Where it fades, a light in its colours follows the music
 * (ui/coverMotion.ts).
 */
function MeltCover({ track, art, light = BACKDROP_DEFAULT }: { track: Track; art: string | null; light?: number }) {
  const playing = usePlayingInView()
  const aura = useRef<HTMLDivElement>(null)
  const none = useRef<HTMLDivElement>(null)
  useCoverGlow("glow", playing, trackKey(track), aura, none)
  return (
    <div className="melt-cover" style={{ "--light": light } as CSSProperties} aria-hidden="true">
      {art && (
        <div ref={aura} className="art-glow">
          <img src={cachedImage(art) ?? art} alt="" referrerPolicy="no-referrer" draggable={false} />
        </div>
      )}
      <div className="melt-side">
        <div className="melt-down">
          <CoverPicture art={art} name={track.title} />
        </div>
      </div>
    </div>
  )
}

/**
 * The cover in its frame: always a square of one size (the frame sets it; the
 * picture fills it, whatever its own shape). As a record it turns while the
 * music plays, in a light of its own colours: two blurred copies behind it that
 * follow the music (ui/coverMotion.ts).
 */
function BigCover({ track, art, motion }: { track: Track; art: string | null; motion: CoverMotion }) {
  // Playing or paused only moves the cover: read here, so pressing play does
  // not draw the whole view again (the lyrics, Up next) with it.
  const playing = usePlayingInView()
  const [sharp, setSharp] = useState<string | null>(null)
  const near = useRef<HTMLDivElement>(null)
  const far = useRef<HTMLDivElement>(null)
  useCoverGlow(motion, playing, trackKey(track), near, far)
  const glowSrc = sharp ?? art
  return (
    <div className={`big-art-wrap motion-${motion} ${playing ? "" : "paused"}`}>
      {/* The music moves the frames; the pictures in them are the blurred ones (app.css). */}
      {motion !== "still" && glowSrc && (
        <>
          <div ref={far} className="art-glow far" aria-hidden="true">
            <img src={cachedImage(glowSrc) ?? glowSrc} alt="" referrerPolicy="no-referrer" draggable={false} />
          </div>
          <div ref={near} className="art-glow" aria-hidden="true">
            <img src={cachedImage(glowSrc) ?? glowSrc} alt="" referrerPolicy="no-referrer" draggable={false} />
          </div>
        </>
      )}
      <div className="cover-disc">
        <div className="cover-spin">
          <CoverPicture art={art} name={track.title} onSharp={setSharp} />
        </div>
      </div>
    </div>
  )
}

/** The ⋯ button: the song's menu (the same as a right click). */
export function MoreButton({ track, menuKey, size = 18, className = "" }: { track: Parameters<typeof openTrackMenu>[1]; menuKey: string; size?: number; className?: string }) {
  const t = useT()
  const open = useStore(menuStore, (m) => m?.key === menuKey)
  return (
    <button
      className={`icon-btn t-more ${className}`}
      aria-label={t.more}
      title={t.more}
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={(e) => {
        // A second click closes the menu it opened (TrackMenu leaves this click to it).
        if (open) return menuStore.set(null)
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
        // In the player bar (at the bottom) it opens above the whole bar, not over it.
        const bar = (e.currentTarget as HTMLElement).closest(".player-bar")?.getBoundingClientRect()
        openTrackMenu({ clientX: r.left, clientY: r.bottom + 4, preventDefault() {} }, track, menuKey, (bar ?? r).top - 6)
      }}
    >
      <More size={size} />
    </button>
  )
}

/** How many of the songs to come the Up next tab lists. */
const UP_NEXT = 12

/** The songs to come, a click plays one (the full list is the queue's). */
function UpNext() {
  const t = useT()
  const queue = useStore(playerStore, (s) => s.queue)
  const index = useStore(playerStore, (s) => s.index)
  const next = queue.slice(index + 1, index + 1 + UP_NEXT)
  if (!next.length) return <div className="empty">{t.emptyQueue}</div>
  return (
    <ol className="up-next">
      {next.map((track, i) => (
        <li key={`${trackKey(track)}:${index + 1 + i}`}>
          <button type="button" onClick={() => jumpTo(index + 1 + i)} onContextMenu={(e) => openTrackMenu(e, track, `queue:${index + 1 + i}`)}>
            <Art src={track.artwork} />
            <span className="up-text">
              <span className="up-title">{track.title}</span>
              <span className="up-artist">
                {track.radio && <Radio size={12} className="radio-tag" />}
                {track.artist}
              </span>
            </span>
          </button>
        </li>
      ))}
    </ol>
  )
}
