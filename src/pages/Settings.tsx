import { useEffect, useRef, useState, type ReactNode } from "react"
import { getVersion } from "@tauri-apps/api/app"
import { useStore } from "../lib/store"
import { appVisibility } from "../lib/visibility"
import { fill, formatPercent, langStore, useT, LANGUAGES } from "../lib/i18n"
import { ipc, type AudioStatus } from "../lib/ipc"
import { formatBytes } from "../lib/format"
import { copyText } from "../lib/clipboard"
import { shortcutKey } from "../lib/keys-core"
import {
  authStore,
  closeSettings,
  detectPlatform,
  loadSettings,
  navigate,
  openLink,
  settingsStore,
  settingsTargetStore,
  settingsWindowStore,
  showSettingsSection,
  toast,
  updateSettings,
  type SettingsSection,
} from "../lib/app"
import { planStore, showPremium } from "../lib/plan"
import type { CacheInfo } from "../lib/types"
import { EQ_FREQUENCIES, EQ_PRESETS } from "../player/engine"
import { eqWithBand } from "../player/dsp"
import { playerStore, toggleRadio } from "../player/player"
import { confirmStore, useModalKeys } from "../ui/Dialog"
import { openShortcuts, shortcutsKeys } from "../ui/Shortcuts"
import { OutputDevicePicker } from "../ui/OutputDevicePicker"
import { EffectsPicker } from "../ui/EffectsPicker"
import { EnhanceSetting } from "../ui/EnhanceSetting"
import { Select } from "../ui/Select"
import { BeatraMark, Close, Download, Drive, Gear, Info, LinkIcon, Palette, Sparkle, Volume, Wrench } from "../ui/icons"
import { SpeedNormal } from "../ui/fx-icons"
import { FolderIcon } from "./LocalFiles"
import { GlobalShortcutsSetting } from "../ui/GlobalShortcutsSetting"
import { AppearanceSetting } from "../ui/AppearanceSetting"
import { ImportSetting } from "../ui/ImportDialog"
import { LocalFoldersSetting } from "../ui/LocalFoldersSetting"
import { ListenBrainzSetting } from "../ui/ListenBrainzSetting"
import { LastfmSetting } from "../ui/LastfmSetting"
import { NowPlayingFileSetting } from "../ui/NowPlayingFileSetting"
import { InviteSetting } from "../ui/InviteSetting"
import { SettingsSearch, focusFirstFound, useSettingsFind } from "../ui/SettingsSearch"
import { SubscriptionSetting, useSubscriptionSection } from "../ui/SubscriptionSetting"
import { Art, Segmented, Switch, VSlider, usePresence } from "../ui/common"
import { withRevision } from "../lib/interface"
import { RELEASES_URL, checkForUpdates, restartToUpdate, updateStore, type UpdateStatus } from "../lib/update"

const REPO = "https://github.com/umutxyp/beatra-player"
/** Beatra’s server on Discord. */
const SUPPORT = "https://discord.com/invite/ACJQzJuckW"

/** The side list, in its order, each with its picture. The account is at the top of the window, with its own. */
const ICONS: Record<Exclude<SettingsSection, "account">, (p: { size?: number }) => ReactNode> = {
  subscription: Sparkle,
  general: Gear,
  appearance: Palette,
  playback: SpeedNormal,
  audio: Volume,
  storage: Drive,
  localFiles: FolderIcon,
  integrations: LinkIcon,
  updates: Download,
  troubleshooting: Wrench,
  about: Info,
}

/**
 * Settings: a window over the page one is on, which stays behind it, out of
 * focus. Its sections down the side, one shown at a time; the search looks
 * through all of them.
 */
export function SettingsWindow() {
  const open = useStore(settingsWindowStore, (w) => w.open)
  const { mounted, shown } = usePresence(open, 240)
  const box = useRef<HTMLDivElement>(null)
  // Escape in a search with something in it empties the search first (SettingsSearch).
  useModalKeys(open, box, closeSettings, (e) => e.key === "Escape" && e.target instanceof HTMLInputElement && !!e.target.value && !!e.target.closest(".settings-search"))
  const t = useT()

  useEffect(() => {
    if (!open || !mounted) return
    box.current?.focus({ preventScroll: true })
    // ⌘F: the search of the settings, while nothing lies over them.
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || shortcutKey(e.key, e.code) !== "f") return
      const dialogs = document.querySelectorAll("[role=dialog][aria-modal=true]")
      if (dialogs.length > 1) return
      e.preventDefault()
      const field = box.current?.querySelector<HTMLInputElement>(".settings-search input")
      field?.focus()
      field?.select()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open, mounted])
  // What moves on the page behind rests: it would be blurred again on every frame.
  useEffect(() => {
    document.documentElement.toggleAttribute("data-behind", mounted)
    return () => document.documentElement.removeAttribute("data-behind")
  }, [mounted])
  // Signed out from here: not open again for the next one who signs in.
  useEffect(() => closeSettings, [])

  if (!mounted) return null
  return (
    <div className={`settings-backdrop${shown ? " open" : ""}`} onPointerDown={(e) => e.target === e.currentTarget && closeSettings()}>
      {/* The window can still be moved by its top edge. */}
      <div className="settings-drag" data-tauri-drag-region />
      <div className="settings-window" ref={box} role="dialog" aria-modal="true" aria-label={t.settings} tabIndex={-1}>
        <SettingsPanes />
      </div>
    </div>
  )
}

function SettingsPanes() {
  const t = useT()
  const s = useStore(settingsStore)
  const user = useStore(authStore, (a) => a.user)
  const plan = useStore(planStore)
  const limits = plan.limits
  /** A feature the plan leaves out, with a way to Premium when it is on sale here. */
  const lockNote = showPremium(plan) ? (
    <button className="premium-lock" onClick={() => navigate({ name: "premium" })}>
      {t.premiumBadge}
    </button>
  ) : null
  const [cache, setCache] = useState<CacheInfo | null>(null)
  const [version, setVersion] = useState("")
  const [repairing, setRepairing] = useState(false)
  const update = useStore(updateStore)
  /** With the interface's own revision, when it was updated apart from the app: "0.3.26 · r2". */
  const shownVersion = withRevision(version, update?.revision)
  const discord = useDiscordStatus(!!s?.discordPresence)
  const radio = useStore(playerStore, (p) => p.radio)
  // Settings → Premium subscription: only for a real subscription the account pays for, or Premium paid ahead (the server decides).
  const subscription = useSubscriptionSection(!!user, !!(plan.premium || user?.plan.isPremium))
  const [query, setQuery] = useState("")
  const body = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const found = useSettingsFind(body, query)
  // Asked for a part of the page (the player bar's quick panel): the whole page again, then there.
  const target = useStore(settingsTargetStore)
  const chosen = useStore(settingsWindowStore, (w) => w.section)
  useEffect(() => {
    if (target) setQuery("")
  }, [target])
  useSettingsTarget(!!s && !query)

  // Each section from its top.
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 })
  }, [chosen])

  useEffect(() => {
    void ipc.cacheInfo().then(setCache, () => {})
    void getVersion().then(setVersion, () => {})
  }, [])

  if (!s)
    return (
      <div className="empty">
        <p>{t.somethingWrong}</p>
        <button type="button" className="btn" onClick={() => void loadSettings().catch(() => {})}>
          {t.retry}
        </button>
      </div>
    )

  const presetOptions = Object.keys(EQ_PRESETS).map((k) => ({ value: k, label: t.presets[k as keyof typeof t.presets] }))
  const setBand = (i: number, v: number) => {
    // From the store, not this render: a drag moves faster than renders. The same value changes nothing.
    const now = settingsStore.get()
    if (!now) return
    const bands = eqWithBand(now.eqBands, i, v)
    if (bands[i] === now.eqBands[i]) return
    // Saved once the knob rests; the sound follows at once.
    void updateSettings({ eqBands: bands, eqPreset: "custom" }, { debounce: 300 })
  }

  const sections: { id: SettingsSection; label: string }[] = [
    ...(user ? [{ id: "account" as const, label: t.account }] : []),
    ...(subscription ? [{ id: "subscription" as const, label: subscription === "prepaid" ? t.premium : t.subscription.title }] : []),
    { id: "general", label: t.general },
    { id: "appearance", label: t.appearance },
    { id: "playback", label: t.playback },
    { id: "audio", label: t.audio },
    { id: "storage", label: t.storage },
    { id: "localFiles", label: t.localFiles },
    { id: "integrations", label: t.integrations },
    { id: "updates", label: t.updates },
    { id: "troubleshooting", label: t.troubleshooting },
    { id: "about", label: t.about },
  ]
  // One that is not there (any more): the first that always is.
  const section = sections.find((sec) => sec.id === chosen) ?? sections.find((sec) => sec.id === "general")!
  const searching = !!query.trim()
  const flat = s.eqBands.every((v) => v === 0)

  /** Shows a section; while searching, one click on what was found goes to it in full. */
  const pick = (id: SettingsSection) => {
    setQuery("")
    showSettingsSection(id)
  }

  const clearCache = () =>
    confirmStore.set({
      title: t.clearCacheTitle,
      text: t.clearCacheConfirm,
      action: t.clearCache,
      danger: true,
      onConfirm: async () => {
        try {
          setCache(await ipc.cacheClear())
          toast(t.cacheCleared, { kind: "success" })
        } catch {
          toast(t.somethingWrong, { kind: "error" })
        }
      },
    })

  return (
    <>
      <div className="settings-side">
        {user && (
          <button type="button" className="settings-me" aria-current={!searching && section.id === "account" ? "page" : undefined} onClick={() => pick("account")}>
            <Art className="avatar" src={user.avatar} round name={user.name} />
            <span className="meta">
              <span className="name">{user.name}</span>
              <span className="what">{t.account}</span>
            </span>
          </button>
        )}
        <SettingsSearch value={query} onChange={setQuery} onEnter={() => focusFirstFound(body.current)} />
        <nav className="settings-nav" aria-label={t.settingsSections}>
          {sections.map(({ id, label }) => {
            if (id === "account" || (found && !found.includes(id))) return null
            const Icon = ICONS[id]
            return (
              <button key={id} type="button" aria-current={!searching && section.id === id ? "page" : undefined} title={label} onClick={() => pick(id)}>
                <Icon size={16} />
                <span>{label}</span>
              </button>
            )
          })}
        </nav>
        <div className="settings-version">{version && `Beatra ${shownVersion}`}</div>
      </div>
      <div className="settings-main">
        <div className="settings-head">
          <h1>{searching ? t.settings : section.label}</h1>
          <button type="button" className="icon-btn" aria-label={t.close} title={t.close} onClick={closeSettings}>
            <Close size={14} />
          </button>
        </div>
        <div className="settings-scroll" ref={scroller}>
          <div className="settings" ref={body} data-section-shown={searching ? undefined : section.id}>
            <p className="settings-none" role="status">
              {found?.length === 0 ? t.noResults : ""}
            </p>

            {user && (
              <Section id="account" title={t.account}>
                <div className="setting">
                  <Art className="avatar" src={user.avatar} round name={user.name} />
                  <div className="s-text">
                    <div style={{ fontWeight: 650 }}>{user.name}</div>
                    <div className="s-hint">
                      {t.signedInAs}
                      {plan.premium || user.plan.isPremium ? ` · ${t.premium}` : plan.monetized ? ` · ${t.free}` : ""}
                    </div>
                  </div>
                  {showPremium(plan) && (
                    <button className="btn primary" onClick={() => navigate({ name: "premium" })}>
                      {t.getPremium}
                    </button>
                  )}
                </div>
                <div className="setting">
                  <div className="s-text">
                    <div>{t.privacyData}</div>
                    <div className="s-hint">{t.privacyDataHint}</div>
                  </div>
                  <button className="btn" onClick={() => navigate({ name: "user", id: user.id })}>
                    {t.viewMyProfile}
                  </button>
                  <button className="btn" onClick={() => navigate({ name: "privacy" })}>
                    {t.managePrivacy}
                  </button>
                </div>
                <InviteSetting />
                <ImportSetting />
                <div className="setting">
                  <div className="s-text">{t.signOutHint}</div>
                  <button className="btn danger" onClick={() => void ipc.signOut()}>
                    {t.signOut}
                  </button>
                </div>
              </Section>
            )}

            {subscription && (
              <Section id="subscription" title={subscription === "prepaid" ? t.premium : t.subscription.title}>
                <SubscriptionSetting />
              </Section>
            )}

            <Section id="playback" title={t.playback}>
              <div className="setting">
                <div className="s-text">
                  <div>{t.autoplay}</div>
                  <div className="s-hint">{t.autoplayHint}</div>
                </div>
                {/* The same switch as the radio button in the player bar. */}
                <Switch label={t.autoplay} on={radio} onChange={(v) => v !== playerStore.get().radio && toggleRadio()} />
              </div>
              <div className="setting">
                <div className="s-text">{t.crossfade}</div>
                {limits.crossfade ? (
                  <>
                    <span style={{ color: "var(--text-2)", minWidth: 90, textAlign: "right" }}>{s.crossfadeSec ? `${s.crossfadeSec} ${t.seconds}` : t.crossfadeOff}</span>
                    <input className="range" type="range" min={0} max={12} step={1} value={s.crossfadeSec} aria-label={t.crossfade} style={{ "--pct": `${(s.crossfadeSec / 12) * 100}%` } as React.CSSProperties} onChange={(e) => void updateSettings({ crossfadeSec: Number(e.target.value) })} />
                  </>
                ) : (
                  lockNote ?? <span style={{ color: "var(--text-2)" }}>{t.crossfadeOff}</span>
                )}
              </div>
            </Section>

            <Section id="audio" title={t.audio}>
              <OutputDevicePicker />
              <div className="setting">
                <div className="s-text">
                  <div>{t.normalize}</div>
                  <div className="s-hint">{t.normalizeHint}</div>
                </div>
                <Switch label={t.normalize} on={s.normalize} onChange={(v) => void updateSettings({ normalize: v })} />
              </div>
              <EnhanceSetting />
              <div className="setting" id="settings-equalizer" data-find={[t.preset, ...presetOptions.map((o) => o.label)].join("\n")}>
                <div className="s-text">{t.equalizer}</div>
                <Switch label={t.equalizer} on={s.eqEnabled} onChange={(v) => void updateSettings({ eqEnabled: v })} />
              </div>
              {/* Off, the equalizer folds away: ten sliders that do nothing are only in the way. */}
              {s.eqEnabled && (
                <div className="eq-block" data-part>
                  <div className="setting">
                    <div className="s-text">{t.preset}</div>
                    <Select
                      value={s.eqPreset in EQ_PRESETS ? s.eqPreset : "custom"}
                      label={t.preset}
                      options={s.eqPreset in EQ_PRESETS ? presetOptions : [...presetOptions, { value: "custom", label: t.presets.custom }]}
                      onChange={(v) => {
                        const bands = EQ_PRESETS[v]
                        if (bands) void updateSettings({ eqPreset: v, eqBands: bands.slice() })
                      }}
                    />
                    <button type="button" className="btn" disabled={flat && s.eqPreset === "flat"} onClick={() => void updateSettings({ eqPreset: "flat", eqBands: EQ_PRESETS.flat.slice() })}>
                      {t.eqReset}
                    </button>
                  </div>
                  {!limits.customEq && (
                    <div className="setting">
                      <div className="s-hint">{t.customEqPremium}</div>
                      {lockNote}
                    </div>
                  )}
                  <div className={`eq ${limits.customEq ? "" : "disabled-block"}`} aria-disabled={!limits.customEq}>
                    {EQ_FREQUENCIES.map((f, i) => (
                      <div className="band" key={f}>
                        <span>{s.eqBands[i] > 0 ? "+" : ""}{s.eqBands[i]}</span>
                        <VSlider label={`${f} Hz`} value={s.eqBands[i] ?? 0} min={-12} max={12} disabled={!limits.customEq} onChange={(v) => setBand(i, v)} />
                        <span>{f >= 1000 ? `${f / 1000}k` : f}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {/* The same tiles as the player bar's quick panel (Effects tab). */}
              <div className="fx-setting" id="settings-effects">
                <div className="setting">
                  <div className="s-text">
                    <div>{t.effects}</div>
                    <div className="s-hint">{t.effectsHint}</div>
                  </div>
                </div>
                <EffectsPicker onPremium={() => navigate({ name: "premium" })} />
              </div>
            </Section>

            <Section id="storage" title={t.storage}>
              <div className="setting">
                <div className="s-text">
                  <div>{t.cacheSize}</div>
                  <div className="s-hint">{t.cacheHint}</div>
                  {cache && <div className="s-hint">{fill(t.cacheUsed, { used: formatBytes(cache.usedBytes), limit: formatBytes(cache.limitBytes), count: cache.count })}</div>}
                </div>
                <Segmented
                  label={t.cacheSize}
                  value={String(s.cacheLimitMb)}
                  options={[1024, 2048, 5120, 10240, 20480, 51200]
                    .filter((mb) => mb <= Math.max(limits.cacheLimitMb, 1024))
                    .map((mb) => ({ value: String(mb), label: formatBytes(mb * 1024 * 1024) }))}
                  onChange={(v) => void updateSettings({ cacheLimitMb: Number(v) }).then(() => ipc.cacheInfo().then(setCache)).catch(() => {})}
                />
              </div>
              <div className="setting">
                <div className="s-text">
                  <div>{t.clearCache}</div>
                  <div className="s-hint">{t.clearCacheHint}</div>
                </div>
                <button className="btn" disabled={cache?.count === 0} onClick={clearCache}>
                  {t.clearCache}
                </button>
              </div>
            </Section>

            <Section id="localFiles" title={t.localFiles}>
              <LocalFoldersSetting />
            </Section>

            <Section id="appearance" title={t.appearance}>
              <AppearanceSetting />
            </Section>

            <Section id="general" title={t.general}>
              {/* Its own name in English too: for someone who landed in a language they can't read. */}
              <div className="setting" data-find={["Language", t.languageAuto, ...LANGUAGES.map((l) => l.name)].join("\n")}>
                <div className="s-text">{t.language}</div>
                <Select
                  value={s.language}
                  label={t.language}
                  options={[{ value: "auto", label: t.languageAuto }, ...LANGUAGES.map((l) => ({ value: l.code, label: l.name }))]}
                  onChange={(v) => void updateSettings({ language: v })}
                />
              </div>
              <div className="setting">
                <div className="s-text">
                  <div>{t.closeToTray}</div>
                  <div className="s-hint">{t.closeToTrayHint}</div>
                </div>
                <Switch label={t.closeToTray} on={s.closeToTray} onChange={(v) => void updateSettings({ closeToTray: v })} />
              </div>
              <div className="setting">
                <div className="s-text">{t.notifications}</div>
                <Switch label={t.notifications} on={s.notifications} onChange={(v) => void updateSettings({ notifications: v })} />
              </div>
              <div className="setting">
                <div className="s-text">{t.releaseNotifications}</div>
                <Switch label={t.releaseNotifications} on={s.releaseNotifications !== false} onChange={(v) => void updateSettings({ releaseNotifications: v })} />
              </div>
              <div className="setting">
                <div className="s-text">{t.miniOnTop}</div>
                <Switch label={t.miniOnTop} on={s.miniOnTop} onChange={(v) => void updateSettings({ miniOnTop: v })} />
              </div>
              <div className="setting">
                <div className="s-text">{t.launchAtLogin}</div>
                <Switch label={t.launchAtLogin} on={s.launchAtLogin} onChange={(v) => void updateSettings({ launchAtLogin: v })} />
              </div>
              {discord?.available && (
                <div className="setting">
                  <div className="s-text">
                    <div>{t.discordPresence}</div>
                    <div className="s-hint">{t.discordPresenceHint}</div>
                    {s.discordPresence && (
                      <div className="s-hint" aria-live="polite">
                        {discord.connected ? t.discordConnected : t.discordNotRunning}
                      </div>
                    )}
                  </div>
                  <Switch label={t.discordPresence} on={s.discordPresence} onChange={(v) => void updateSettings({ discordPresence: v })} />
                </div>
              )}
              {discord?.available && s.discordPresence && (
                <div className="setting" data-part>
                  <div className="s-text">
                    <div>{t.discordOwnFiles}</div>
                    <div className="s-hint">{t.discordOwnFilesHint}</div>
                  </div>
                  <Switch label={t.discordOwnFiles} on={s.discordOwnFiles} onChange={(v) => void updateSettings({ discordOwnFiles: v })} />
                </div>
              )}
              <div className="setting">
                <div className="s-text">
                  <div>{t.keyboardShortcuts}</div>
                  <div className="s-hint">{fill(t.shortcutsHint, { keys: shortcutsKeys() })}</div>
                </div>
                <button className="btn" onClick={openShortcuts}>
                  {t.showShortcuts}
                </button>
              </div>
              <GlobalShortcutsSetting />
            </Section>

            <Section id="integrations" title={t.integrations}>
              <ListenBrainzSetting />
              <LastfmSetting />
              <NowPlayingFileSetting />
            </Section>

            <Section id="updates" title={t.updates}>
              {/* A package manager (Flatpak, Scoop, the AUR, …) updates this copy: nothing to switch or check here. */}
              {!update?.managed && (
                <div className="setting">
                  <div className="s-text">
                    <div>{t.autoUpdate}</div>
                    <div className="s-hint">{t.autoUpdateHint}</div>
                  </div>
                  <Switch label={t.autoUpdate} on={s.autoUpdate} onChange={(v) => void updateSettings({ autoUpdate: v })} />
                </div>
              )}
              <div className="setting">
                <div className="s-text">
                  <div>{fill(t.updateCurrent, { version: shownVersion })}</div>
                  <div className="s-hint" aria-live="polite">{updateLine(update, t)}</div>
                </div>
                {update?.managed ? null : update?.phase === "ready" ? (
                  <button className="btn primary" onClick={() => void restartToUpdate()}>
                    {t.updateRestart}
                  </button>
                ) : update?.phase === "available" ? (
                  <button className="btn primary" onClick={() => void checkForUpdates()}>
                    {t.updateNow}
                  </button>
                ) : update?.phase === "error" ? (
                  <button className="btn" onClick={() => openLink(RELEASES_URL)}>
                    {t.updateDownloadPage}
                  </button>
                ) : (
                  <button className="btn" disabled={update?.phase === "checking" || update?.phase === "downloading"} onClick={() => void checkForUpdates()}>
                    {t.checkUpdates}
                  </button>
                )}
              </div>
            </Section>

            <Section id="troubleshooting" title={t.troubleshooting}>
              <div className="setting">
                <div className="s-text">
                  <div>{t.reportProblem}</div>
                  <div className="s-hint">{t.reportProblemHint}</div>
                </div>
                <button className="btn" onClick={() => void copyDiagnostics(t)}>
                  {t.copyDiagnostics}
                </button>
                <button className="btn" onClick={() => void reportProblem(shownVersion)}>
                  {t.reportOpen}
                </button>
              </div>
              <div className="setting">
                <div className="s-text">
                  <div>{t.developerMode}</div>
                  <div className="s-hint">{t.developerModeHint}</div>
                </div>
                <Switch label={t.developerMode} on={s.developerMode} onChange={(v) => void updateSettings({ developerMode: v })} />
              </div>
              {s.developerMode && <DevLog />}
              <div className="setting">
                <div className="s-text">
                  <div>{t.repairTitle}</div>
                  <div className="s-hint">{t.repairHint}</div>
                </div>
                <button
                  className="btn"
                  disabled={repairing}
                  onClick={() => {
                    setRepairing(true)
                    ipc.repairRestart().catch(() => {
                      setRepairing(false)
                      toast(t.somethingWrong, { kind: "error" })
                    })
                  }}
                >
                  {t.repairButton}
                </button>
              </div>
            </Section>

            <Section id="about" title={t.about}>
              <div className="setting about-app">
                <BeatraMark className="about-mark" />
                <div className="s-text">
                  <div className="about-name">Beatra</div>
                  <div className="s-hint">
                    {t.version} {shownVersion}
                  </div>
                </div>
                <button type="button" className="btn" onClick={() => void openLink("https://beatra.app")}>
                  beatra.app
                </button>
              </div>
              <div className="setting">
                <p className="s-text about-text">{t.aboutApp.text}</p>
              </div>
              <div className="setting">
                <div className="s-text">
                  <div>
                    <bdi>Codeshare Technology Ltd</bdi>
                  </div>
                  <div className="s-hint">{t.aboutApp.company}</div>
                  <div className="s-hint">
                    {fill(t.aboutApp.companyNumber, { number: "16672504" })} · <bdi>124 City Road, London</bdi>
                  </div>
                </div>
                <button type="button" className="btn" onClick={() => void openLink("https://codeshare.me")}>
                  codeshare.me
                </button>
              </div>
              <div className="setting">
                <div className="s-text">
                  <div>{t.openSource}</div>
                  <div className="s-hint">{t.aboutApp.code}</div>
                </div>
                <button type="button" className="btn" onClick={() => void openLink(REPO)}>
                  {t.viewSource}
                </button>
              </div>
              <div className="setting about-links">
                <button type="button" className="link-btn" onClick={() => void openLink(SUPPORT)}>
                  {t.aboutApp.support}
                </button>
                <button type="button" className="link-btn" onClick={() => void openLink("https://beatra.app/privacy")}>
                  {t.aboutApp.privacy}
                </button>
                <button type="button" className="link-btn" onClick={() => void openLink("https://beatra.app/terms")}>
                  {t.aboutApp.terms}
                </button>
              </div>
            </Section>
          </div>
        </div>
      </div>
    </>
  )
}

/**
 * Brings the part of Settings asked for (openSettingsAt: the player bar's
 * quick equalizer) into view once the window is drawn, and gives its switch the
 * focus, so the keyboard goes on from there.
 */
function useSettingsTarget(ready: boolean) {
  const target = useStore(settingsTargetStore)
  useEffect(() => {
    if (!target || !ready) return
    // After the section's own scroll back to the top.
    const frame = requestAnimationFrame(() => {
      settingsTargetStore.set(null)
      const el = document.getElementById(`settings-${target}`)
      const scroller = el?.closest<HTMLElement>(".settings-scroll")
      if (!el || !scroller) return
      const top = scroller.scrollTop + el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12
      const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches
      scroller.scrollTo({ top, behavior: smooth ? "smooth" : "auto" })
      // A part's switch, or for the effects the chosen tile.
      if (target !== "headphones") el.querySelector<HTMLElement>("[role=switch], [role=radio][tabindex='0']")?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [target, ready])
}

function Section({ id, title, children }: { id: SettingsSection; title: string; children: ReactNode }) {
  return (
    <section className="settings-group" id={`settings-${id}`} data-section={id} aria-labelledby={`settings-${id}-h`}>
      <h2 id={`settings-${id}-h`}>{title}</h2>
      <div className="settings-card">{children}</div>
    </section>
  )
}

/** The diagnostic log to the clipboard (it is always kept, in memory; Developer mode only shows it). */
async function copyDiagnostics(t: ReturnType<typeof useT>) {
  try {
    await copyText(await ipc.devLogs())
    toast(t.devLogsCopied, { kind: "success" })
  } catch {
    toast(t.somethingWrong, { kind: "error" })
  }
}

/**
 * Opens a new GitHub issue, filled in with what helps and nothing personal:
 * the version, the system and how the sound is played. No device names, no
 * account, no log (the person may attach that themselves).
 */
async function reportProblem(version: string) {
  const audio = await ipc.audioStatus().then(describeAudio, () => "unknown")
  const os = /\(([^)]{1,80})\)/.exec(navigator.userAgent)?.[1] ?? "unknown"
  const body = [
    "### What happened?",
    "",
    "",
    "### What did you expect to happen?",
    "",
    "",
    "### Steps to reproduce",
    "1. ",
    "",
    "---",
    `- Beatra: ${version || "unknown"}`,
    `- System: ${detectPlatform()} (${os})`,
    `- Audio: ${audio}`,
    `- Language: ${langStore.get()}`,
    "",
    "<!-- If you can, attach the diagnostic log: Settings → Troubleshooting → Copy diagnostic log. -->",
  ].join("\n")
  const url = `${REPO}/issues/new?title=${encodeURIComponent("[Bug] ")}&body=${encodeURIComponent(body)}`
  openLink(url)
}

/** How the sound is played, without the output device's name (it can carry a person's name). */
function describeAudio(s: AudioStatus): string {
  if (s.disabled) return "native engine off (web audio)"
  if (!s.available) return `native engine unavailable${s.error && /^[a-z_]{1,40}$/.test(s.error) ? ` (${s.error})` : ""} (web audio)`
  return `native · ${s.rate} Hz · ${s.channels} ch${s.format ? ` · ${s.format}` : ""}`
}

/** Whether this build offers Discord Rich Presence, and (while it is on) whether Discord is connected. */
function useDiscordStatus(on: boolean) {
  const [status, setStatus] = useState<{ available: boolean; connected: boolean } | null>(null)
  useEffect(() => {
    let alive = true
    const refresh = () => void ipc.discordStatus().then((s) => alive && setStatus(s), () => {})
    refresh()
    // Connecting takes a moment, and Discord may be opened or closed meanwhile.
    const timer = on ? window.setInterval(() => !appVisibility.hidden && refresh(), 3000) : undefined
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [on])
  return status
}

/** The diagnostic log, newest at the bottom, refreshed while it is on screen. */
function DevLog() {
  const t = useT()
  const [text, setText] = useState("")
  const box = useRef<HTMLPreElement>(null)

  const refresh = () =>
    ipc.devLogs().then((next) => {
      const el = box.current
      // Follow new lines only when already at the bottom: reading older ones is not interrupted.
      const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 24
      setText(next)
      if (atBottom) requestAnimationFrame(() => box.current && (box.current.scrollTop = box.current.scrollHeight))
    }, () => {})

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      if (!appVisibility.hidden) void refresh()
    }, 2000)
    return () => clearInterval(timer)
  }, [])

  const copy = async () => {
    try {
      await copyText(await ipc.devLogs())
      toast(t.devLogsCopied, { kind: "success" })
    } catch {
      toast(t.somethingWrong, { kind: "error" })
    }
  }

  return (
    <>
      <div className="setting" data-part>
        <div className="s-text">
          <div className="s-hint">{t.devLogsHint}</div>
        </div>
        <button className="btn" onClick={() => void copy()}>
          {t.devLogsCopy}
        </button>
        <button className="btn" onClick={() => void ipc.devLogsClear().then(refresh, () => toast(t.somethingWrong))}>
          {t.devLogsClear}
        </button>
      </div>
      <div className="setting" data-part>
        <pre className="devlog" ref={box} tabIndex={0} aria-label={t.developerMode}>
          {text}
        </pre>
      </div>
    </>
  )
}

function updateLine(u: UpdateStatus | null, t: ReturnType<typeof useT>): string {
  if (u?.managed) return fill(t.updateManaged, { manager: u.managed })
  switch (u?.phase) {
    case "checking":
      return t.updateChecking
    case "upToDate":
      return t.updateUpToDate
    case "available":
      return fill(t.updateAvailableTitle, { version: u.version ?? "" })
    case "downloading":
      return fill(t.updateDownloading, { version: u.version ?? "", percent: u.progress != null ? formatPercent(Math.round(u.progress * 100)) : "" }).trim()
    case "ready":
      return fill(t.updateReadyTitle, { version: u.version ?? "" })
    case "error":
      return u.error === "network" ? t.updateFailedNetwork : t.updateFailedText
    default:
      return ""
  }
}
