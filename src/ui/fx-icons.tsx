/**
 * The pictures of the sound effects and the playback speeds
 * (ui/EffectsPicker.tsx), drawn with the app's own line (ui/icons.tsx: 24px
 * grid, 1.75 stroke, round ends), in the colour of the text around them.
 */

type P = { size?: number }

const Glyph = ({ size = 20, children }: P & { children: React.ReactNode }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {children}
  </svg>
)
const dot = { fill: "currentColor", stroke: "none" } as const

/** No effect: a circle struck through. */
export const FxOff = (p: P) => (
  <Glyph {...p}>
    <circle cx="12" cy="12" r="8.25" />
    <path d="M6.2 6.2 17.8 17.8" />
  </Glyph>
)

/** 8D audio: the listener, and the sound going round them. */
export const Fx8d = (p: P) => (
  <Glyph {...p}>
    <path d="M19.36 8.87A8 8 0 1 1 15.13 4.64" />
    <circle cx="17.66" cy="6.34" r="1.9" {...dot} />
    <circle cx="12" cy="12" r="2.6" />
  </Glyph>
)

/** Concert hall: its arch, and the door in it. */
export const FxHall = (p: P) => (
  <Glyph {...p}>
    <path d="M4.25 19.5v-7.25a7.75 7.75 0 0 1 15.5 0v7.25" />
    <path d="M8.75 19.5v-6.25a3.25 3.25 0 0 1 6.5 0v6.25" />
    <path d="M2.5 19.5h19" />
  </Glyph>
)

/** Wide stereo: the sound opening out to both sides. */
export const FxWide = (p: P) => (
  <Glyph {...p}>
    <path d="M12 6v12" />
    <path d="M8.25 12h-5.5M5.5 9.25 2.75 12l2.75 2.75M15.75 12h5.5M18.5 9.25 21.25 12l-2.75 2.75" />
  </Glyph>
)

/** Karaoke: a microphone in the hand. */
export const FxKaraoke = (p: P) => (
  <Glyph {...p}>
    <circle cx="15.5" cy="8.5" r="4.75" />
    <path d="m12.15 5.15 6.7 6.7" />
    <path d="M11 10.1 4.6 17.3a1.5 1.5 0 0 0 .05 2.05 1.5 1.5 0 0 0 2.05.05l7.2-6.4" />
  </Glyph>
)

/** Lo-fi radio: an old radio, its aerial up. */
export const FxRadio = (p: P) => (
  <Glyph {...p}>
    <rect x="3.25" y="8.5" width="17.5" height="11" rx="2.25" />
    <path d="M7.5 8.5 16.5 4M14.75 12.25h2.75M14.75 15.75h2.75" />
    <circle cx="8.75" cy="14" r="2.4" />
  </Glyph>
)

/** Party next door: a door, and the music coming through the wall. */
export const FxDoor = (p: P) => (
  <Glyph {...p}>
    <path d="M4.5 19.5V6A1.75 1.75 0 0 1 6.25 4.25h5.5A1.75 1.75 0 0 1 13.5 6v13.5M2.5 19.5h13" />
    <circle cx="10.6" cy="12.25" r="1.1" {...dot} />
    <path d="M17 9.25a4.6 4.6 0 0 1 0 5.5M19.75 6.75a8.6 8.6 0 0 1 0 10.5" />
  </Glyph>
)

/** The song's own speed: play. */
export const SpeedNormal = (p: P) => (
  <Glyph {...p}>
    <path d="M7.75 5.9v12.2a1 1 0 0 0 1.53.85l9.7-6.1a1 1 0 0 0 0-1.7l-9.7-6.1a1 1 0 0 0-1.53.85z" />
  </Glyph>
)

/** Slowed: a night moon. */
export const SpeedSlowed = (p: P) => (
  <Glyph {...p}>
    <path d="M19.75 14.4A8.25 8.25 0 1 1 9.6 4.25a6.5 6.5 0 0 0 10.15 10.15z" />
  </Glyph>
)

/** A dial, its needle pointing to `to`. */
const Dial = ({ to, ...p }: P & { to: string }) => (
  <Glyph {...p}>
    <path d="M5.4 18.5a8.75 8.75 0 1 1 13.2 0" />
    <path d={`M12 13.25 ${to}`} />
    <circle cx="12" cy="13.25" r="1.5" {...dot} />
  </Glyph>
)
/** Slow motion: the needle low. */
export const SpeedSlowmo = (p: P) => <Dial {...p} to="7.6 11.6" />
/** Sped up: the needle high. */
export const SpeedFast = (p: P) => <Dial {...p} to="15.4 9.4" />

/** Nightcore: a bolt. */
export const SpeedNightcore = (p: P) => (
  <Glyph {...p}>
    <path d="M13.25 3.25 5.1 13.1a.75.75 0 0 0 .58 1.23H11l-.9 6.42 8.8-10.1a.75.75 0 0 0-.57-1.24h-5.4z" />
  </Glyph>
)
