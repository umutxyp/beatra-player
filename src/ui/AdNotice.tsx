import { memo } from "react"
import { useStore } from "../lib/store"
import { formatTime } from "../lib/format"
import { useT } from "../lib/i18n"
import { currentRoute, navigate, navStore } from "../lib/app"
import { planMoney, planStore, showPremium } from "../lib/plan"
import { adDoneStore, adStore, hideAdDone } from "../player/ads"
import { Close, Note } from "./icons"
import { uiStore } from "./ui"

/**
 * While an ad plays, a card above the player bar says so where it can be
 * seen: what is playing, how long until the music comes back, and, where
 * Premium is on sale, what it brings, its price and the way to it. When the ad
 * is over the card stays a while longer (ads.ts, AD_DONE_MS) and can be closed:
 * the countdown gives way to a note and a little confetti, while the player
 * bar already shows the song again.
 */
export const AdNotice = memo(function AdNotice() {
  const t = useT()
  const ad = useStore(adStore, (a) => !!a)
  const over = useStore(adDoneStore) && !ad
  const pkg = useStore(planStore, (p) => (showPremium(p) ? p.package : null))
  // On the Premium page itself there is nothing to lead to.
  const there = useStore(navStore, () => currentRoute().name === "premium")
  const nowPlaying = useStore(uiStore, (u) => u.nowPlaying)
  if (!ad && !(over && !there)) return null
  return (
    // In the middle of the page's column, not of the window (Now Playing has the whole window).
    <div className={`ad-notice-place${nowPlaying ? " whole" : ""}`}>
      <aside className={`ad-notice${pkg ? " offer" : ""}${over ? " over" : ""}`} aria-label={over ? undefined : t.adLabel}>
        {over ? (
          <span className="ad-notice-done" aria-hidden="true">
            {CONFETTI.map((style, i) => (
              <i key={i} style={style} />
            ))}
            <span>
              <Note size={24} />
            </span>
          </span>
        ) : (
          <Countdown />
        )}
        <div className="ad-notice-text">
          <b>
            {!over && <span className="ad-badge">{t.adLabel}</span>}
            {over ? t.adDone : t.adPlaying}
          </b>
          <span>{pkg ? `${t.premium}: ${[t.perkNoAds, t.perkQuality, t.perkEffects].join(" · ")}` : t.adThanks}</span>
        </div>
        {pkg && !there && (
          <div className="ad-notice-buy">
            <button type="button" onClick={() => navigate({ name: "premium" })}>
              {t.getPremium}
            </button>
            <span>
              {planMoney(pkg.monthly, pkg.currency)} {t.perMonth}
            </span>
          </div>
        )}
        {over && (
          <button type="button" className="icon-btn ad-notice-close" aria-label={t.close} title={t.close} onClick={hideAdDone}>
            <Close size={14} />
          </button>
        )}
      </aside>
    </div>
  )
})

const RADIUS = 25
const AROUND = 2 * Math.PI * RADIUS

/** The seconds left, in a ring that empties. */
function Countdown() {
  const remaining = useStore(adStore, (a) => a?.remaining ?? 0)
  const duration = useStore(adStore, (a) => a?.duration ?? 0)
  const left = duration ? Math.min(1, remaining / duration) : 1
  return (
    <span className="ad-notice-count" aria-hidden="true">
      <svg viewBox="0 0 56 56">
        <circle cx="28" cy="28" r={RADIUS} />
        <circle cx="28" cy="28" r={RADIUS} strokeDasharray={AROUND} strokeDashoffset={AROUND * (1 - left)} />
      </svg>
      <b>{formatTime(remaining)}</b>
    </span>
  )
}

/** The confetti's pieces: where each flies (mostly up), how it turns, its colour. app.css moves them. */
const CONFETTI = Array.from({ length: 32 }, (_, i) => {
  const angle = -Math.PI / 2 + ((i / 31) * 2 - 1) * 1.9
  const reach = 60 + ((i * 37) % 70)
  return {
    "--x": `${Math.round(Math.cos(angle) * reach)}px`,
    "--y": `${Math.round(Math.sin(angle) * reach)}px`,
    "--turn": `${((i * 97) % 540) - 270}deg`,
    background: ["#f5c451", "#ff5f6d", "#3d8bff", "#34c77b", "#b06cff"][i % 5],
    animationDelay: `${(i * 13) % 90}ms`,
  } as React.CSSProperties
})
