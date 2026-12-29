/**
 * The pictures of the sound effects and the playback speeds
 * (ui/EffectsPicker.tsx): solid shapes in two tones, white on each one's own
 * coloured badge (styles/effects.css). The faint tone is the space around the
 * sound, the full one the sound itself.
 */

type P = { size?: number }

const Glyph = ({ size = 20, children }: P & { children: React.ReactNode }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
    {children}
  </svg>
)
const line = { fill: "none", stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round" } as const

/** No effect: a circle struck through. */
export const FxOff = (p: P) => (
  <Glyph {...p}>
    <circle cx="12" cy="12" r="8" {...line} strokeWidth="2.4" />
    <path d="M6.5 6.5 17.5 17.5" {...line} strokeWidth="2.4" />
  </Glyph>
)

/** 8D audio: the listener, and the sound going round them with its trail. */
export const Fx8d = (p: P) => (
  <Glyph {...p}>
    <circle cx="12" cy="12" r="8.6" {...line} strokeWidth="1.8" opacity="0.35" />
    <path d="M4.2 8.4A8.6 8.6 0 0 1 16.3 4.6" {...line} strokeWidth="2.2" opacity="0.7" />
    <circle cx="18.4" cy="6.2" r="3" />
    <circle cx="12" cy="12" r="3.9" />
  </Glyph>
)

/** Concert hall: the arches of a stage, one inside the other. */
export const FxHall = (p: P) => (
  <Glyph {...p}>
    <path d="M2 20.5V12a10 10 0 0 1 20 0v8.5h-3.2V12a6.8 6.8 0 0 0-13.6 0v8.5z" opacity="0.4" />
    <path d="M6.6 20.5V12a5.4 5.4 0 0 1 10.8 0v8.5h-2.6V12a2.8 2.8 0 0 0-5.6 0v8.5z" opacity="0.75" />
    <circle cx="12" cy="12.2" r="1.7" />
    <path d="M10.3 20.5v-3.8a1.7 1.7 0 0 1 3.4 0v3.8z" />
  </Glyph>
)

/** Wide stereo: the sound opening out to both sides. */
export const FxWide = (p: P) => (
  <Glyph {...p}>
    <rect x="10.7" y="5" width="2.6" height="14" rx="1.3" />
    <rect x="6.9" y="8" width="2.4" height="8" rx="1.2" opacity="0.55" />
    <rect x="14.7" y="8" width="2.4" height="8" rx="1.2" opacity="0.55" />
    <path d="M5 8.7v6.6a.9.9 0 0 1-1.5.7L.9 12.7a.95.95 0 0 1 0-1.4L3.5 8a.9.9 0 0 1 1.5.7zM19 8.7v6.6a.9.9 0 0 0 1.5.7l2.6-3.3a.95.95 0 0 0 0-1.4L20.5 8a.9.9 0 0 0-1.5.7z" />
  </Glyph>
)

/** Karaoke: a microphone on its stand. */
export const FxKaraoke = (p: P) => (
  <Glyph {...p}>
    <rect x="8" y="2" width="8" height="12.6" rx="4" />
    <path d="M5 11.2a7 7 0 0 0 14 0" {...line} strokeWidth="2" opacity="0.55" />
    <path d="M12 18.4v3M8.6 21.6h6.8" {...line} strokeWidth="2" opacity="0.55" />
  </Glyph>
)

/** Lo-fi radio: an old radio, its aerial up. */
export const FxRadio = (p: P) => (
  <Glyph {...p}>
    <path d="M7 7.6 17 3" {...line} strokeWidth="2" opacity="0.6" />
    <path
      fillRule="evenodd"
      d="M5 7.4h14A2.6 2.6 0 0 1 21.6 10v8.2a2.6 2.6 0 0 1-2.6 2.6H5a2.6 2.6 0 0 1-2.6-2.6V10A2.6 2.6 0 0 1 5 7.4zm3.7 3.3a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8zm6.3.6a1 1 0 0 0 0 2h2.9a1 1 0 0 0 0-2zm0 3.7a1 1 0 0 0 0 2h2.9a1 1 0 0 0 0-2z"
    />
    <circle cx="8.7" cy="14.1" r="1.5" />
  </Glyph>
)

/** Party next door: a door, and the music coming through the wall. */
export const FxDoor = (p: P) => (
  <Glyph {...p}>
    <path fillRule="evenodd" d="M4.8 2.6h6.9a2 2 0 0 1 2 2v16.8H2.8V4.6a2 2 0 0 1 2-2zm5.7 8.1a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6z" />
    <path d="M16.6 9a4.4 4.4 0 0 1 0 6" {...line} strokeWidth="2.1" opacity="0.8" />
    <path d="M19.5 6.4a8.2 8.2 0 0 1 0 11.2" {...line} strokeWidth="2.1" opacity="0.45" />
  </Glyph>
)

/** The song's own speed: play. */
export const SpeedNormal = (p: P) => (
  <Glyph {...p}>
    <path transform="translate(-1.2 0)" d="M7.5 5.2v13.6a1.5 1.5 0 0 0 2.3 1.27l10.5-6.8a1.5 1.5 0 0 0 0-2.54L9.8 3.93A1.5 1.5 0 0 0 7.5 5.2z" />
  </Glyph>
)

/** Slowed: a night moon and two stars. */
export const SpeedSlowed = (p: P) => (
  <Glyph {...p}>
    <path d="M10.2 3.2a.9.9 0 0 0-1.2-1A10 10 0 1 0 21.8 15a.9.9 0 0 0-1-1.2A9 9 0 0 1 10.2 3.2z" />
    <path d="M17 2.6l.95 2.45L20.4 6l-2.45.95L17 9.4l-.95-2.45L13.6 6l2.45-.95z" opacity="0.7" />
    <circle cx="20.7" cy="10.4" r="1.1" opacity="0.5" />
  </Glyph>
)

/** A dial, its needle at `to` degrees from upright, lit up to there. */
const Dial = ({ to, lit, ...p }: P & { to: number; lit: string }) => (
  <Glyph {...p}>
    <path d="M4.9 18.6A9.3 9.3 0 1 1 19.1 18.6" {...line} strokeWidth="2.6" opacity="0.35" />
    <path d={lit} {...line} strokeWidth="2.6" />
    <g transform={`rotate(${to} 12 12.6)`}>
      <path d="M10.5 12.6 11.4 6.9a.6.6 0 0 1 1.2 0l.9 5.7z" />
    </g>
    <circle cx="12" cy="12.8" r="2.3" />
  </Glyph>
)
/** Slow motion: the needle low. */
export const SpeedSlowmo = (p: P) => <Dial {...p} to={-68} lit="M4.9 18.6A9.3 9.3 0 0 1 3.05 10" />
/** Sped up: the needle high. */
export const SpeedFast = (p: P) => <Dial {...p} to={58} lit="M4.9 18.6A9.3 9.3 0 0 1 20.3 8.3" />

/** Nightcore: a bolt. */
export const SpeedNightcore = (p: P) => (
  <Glyph {...p}>
    <path d="M13.9 1.9 4.6 13a1 1 0 0 0 .77 1.64h5.03l-1.5 6.7c-.24 1.07 1.12 1.76 1.83.92L19.9 11.1a1 1 0 0 0-.76-1.65h-5.04l1.6-6.6c.26-1.08-1.09-1.81-1.8-.95z" />
  </Glyph>
)
