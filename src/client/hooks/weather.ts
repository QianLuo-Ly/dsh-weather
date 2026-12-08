/**
 * Weather behaviour hooks — location, feed, saved cities, severe notifications,
 * tab title and day detail. All hooks take the sanitized config section plus a
 * ConfigForm and return plain state; units are applied in units.ts, not here.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  deepEqual,
  locationIdentityKey,
  MAX_SAVED_LOCATIONS,
  placeKey,
  REFRESH_RANGE,
  sanitizeSavedLocations,
  sanitizeText,
  type SavedLocation,
  type WeatherConfig,
} from '../../config-shared'
import { evaluateAlerts } from '../data/alerts'
import {
  cityLevelName,
  CURRENT_LOCATION_LABEL,
  resolveAutoLocation,
  resolveFreshIfDrifted,
  type GeoLocation,
} from '../data/geolocation'
import {
  fetchDayDetail,
  fetchWeather,
  type DayDetail,
  type WeatherData,
} from '../data/weather-api'
import { CONDITION_EMOJIS, rainOnsetRounded } from '../data/condition'
import { DESCRIBE_EMOJIS, describeSky, glyphEmoji, skyEvidenceOf } from '../data/describe'
import { payloadMatchesLocation } from '../data/location-match'
import { tempText, windText } from '../shared/units'

/**
 * Minimum gap (ms) between location re-checks — a persist re-runs the location
 * effect, and that cascade must not fire another network probe. The steady-state
 * cadence is the weather refresh interval (`refreshMinutes`), so both follow the
 * same setting.
 */
const DRIFT_PROBE_MIN_GAP_MS = 60_000
/** Upper bound on the in-memory notification dedupe map. */
const NOTIFY_DEDUPE_MAX = 24

/**
 * Matches this plugin's own tab-title prefix (`<emoji> <label> <temp> <name> —`);
 * an unrecognised prefix is adopted as the base and the title grows a copy of
 * itself each write. Emoji list comes from `condition.ts`, the label segment is
 * required, and the optional sign covers sub-zero `tempText` output.
 */
/** Emoji this plugin may have written into the title — from either description layer, so a
 * title written before the switch to {@link describeSky} is still recognised and stripped. */
const TITLE_EMOJIS = [...new Set([...CONDITION_EMOJIS, ...DESCRIBE_EMOJIS])]
const TITLE_PREFIX_RE = new RegExp(`^(?:${TITLE_EMOJIS.join('|')}) \\S+ -?\\d+°[CF] .+? — `)

/**
 * `addCurrent` refuses to save the automatic location while its name is still
 * {@link CURRENT_LOCATION_LABEL} — the geocoder returns that sentinel when it
 * cannot name the coordinates, so it must not become a saved city. The constant
 * lives in geolocation.ts.
 */

/** Manual-mode display name reduced to city level (`广东省广州市番禺区` → `广东省广州市`). */
function manualDisplayName(cityName: string | undefined): string {
  const raw = cityName?.trim()
  const reduced = raw !== undefined && raw !== '' ? cityLevelName(raw) : ''
  return reduced !== '' ? reduced : CURRENT_LOCATION_LABEL
}

/**
 * Location implied by config alone: manual coordinates. Auto mode always
 * resolves fresh — a stored auto fix is last session's `getCurrentPosition`,
 * and a same-city drift is invisible to a distance gate, so showing it means
 * every launch starts a few km off until the user re-locates by hand.
 */
function manualLocationFrom(effective: WeatherConfig): GeoLocation | null {
  if (effective.locationMode !== 'manual') return null
  if (effective.latitude === undefined || effective.longitude === undefined) {
    throw new Error('手动模式缺少坐标，请在 设置 → 天气 中填写')
  }
  return {
    name: manualDisplayName(effective.cityName),
    latitude: effective.latitude,
    longitude: effective.longitude,
    source: 'manual',
  }
}

/**
 * Displayed place name: manual 显示名称, otherwise the place resolved for THIS
 * page load. The old auto cache is deliberately ignored (it lags a move).
 */
export function placeNameOf(effective: WeatherConfig, location: GeoLocation | null): string {
  if (effective.locationMode === 'manual') return manualDisplayName(effective.cityName)
  return location?.name ?? '定位中…'
}

/** Generate a stable-ish id for a newly saved city. */
function newSavedId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Stable empty list — a fresh `[]` per render would re-fire the config effect
 * while the settings namespace has not resolved yet.
 */
const EMPTY_SAVED: SavedLocation[] = []

// ── Location ────────────────────────────────────────────────────────────────

export interface AutoLocationState {
  location: GeoLocation | null
  /** True while the browser fix / IP fallback / manual coords are resolving. */
  locating: boolean
  /** Resolution failure message (null after a success). */
  error: string | null
  /** Re-run resolution, bypassing the cached auto location exactly once. */
  relocate: () => void
  /** Transient "network moved → switched to X" notice, auto-cleared. */
  driftNotice: string | null
}

/**
 * Resolve the active location from config, cache the auto result as a display hint,
 * and keep following the real position while the page stays open (same-place
 * early-out for config-only re-renders, otherwise a drift re-check of any source).
 */
export function useAutoLocation(options: {
  scope: ConfigForm<WeatherConfig>
  effective: WeatherConfig
}): AutoLocationState {
  const { effective } = options
  const [location, setLocation] = useState<GeoLocation | null>(null)
  // Starts true so consumers show "定位中…" rather than a transient "加载失败".
  const [locating, setLocating] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [relocateTick, setRelocateTick] = useState(0)
  const lastDriftProbeRef = useRef(0)
  const driftTimerRef = useRef<number | null>(null)
  const [driftNotice, setDriftNotice] = useState<string | null>(null)
  // Mirrored for the async drift path — toggling must not re-run the locate chain.
  const alertsEnabledRef = useRef(effective.alertsEnabled)
  alertsEnabledRef.current = effective.alertsEnabled

  const showDrift = useCallback((newName: string, notify: boolean): void => {
    setDriftNotice(`已切换到 ${newName}`)
    if (driftTimerRef.current !== null) window.clearTimeout(driftTimerRef.current)
    driftTimerRef.current = window.setTimeout(() => setDriftNotice(null), 6000)
    if (notify && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        new Notification('📍 天气位置已自动切换', {
          body: `检测到网络变化，已切换到 ${newName}`,
          tag: 'dsh-weather-drift',
        })
      } catch {
        // notification construction can throw in restricted contexts — ignore
      }
    }
  }, [])

  // Clear a pending drift-toast timer on unmount.
  useEffect(() => () => {
    if (driftTimerRef.current !== null) window.clearTimeout(driftTimerRef.current)
  }, [])

  // Resolve on mount, on location-setting changes, and on explicit relocate.
  // Always a fresh measurement: a stored auto fix is last session's position, and
  // a same-city drift never crosses the 50 km gate — that stale fix is why a
  // launch used to start a few km off until 重新定位 was clicked.
  useEffect(() => {
    if (!effective.enabled) return
    let cancelled = false
    setLocating(true)
    setError(null)
    void (async () => {
      try {
        const loc = manualLocationFrom(effective) ?? await resolveAutoLocation()
        if (cancelled) return
        // Keep the periodic probe from firing right on top of a fresh resolve.
        lastDriftProbeRef.current = Date.now()
        setLocation(loc)
        setLocating(false)
      } catch (err) {
        if (cancelled) return
        setLocating(false)
        setError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [
    effective.enabled,
    effective.locationMode,
    effective.latitude,
    effective.longitude,
    relocateTick,
  ])

  // Periodic re-check of the SHOWN fix (auto only), on the weather refresh
  // cadence: a move that happens while the page stays open is adopted without a
  // reload. The reference is the in-memory location, never a stored one.
  useEffect(() => {
    if (!effective.enabled || effective.locationMode !== 'auto' || location === null) return
    let cancelled = false
    const probe = (): void => {
      // A hidden tab must not re-resolve (three IP providers + GPS + geocode);
      // mobile browsers keep background tabs alive for hours. The shared gate
      // also keeps tab-flipping from becoming a probe storm.
      if (document.hidden || Date.now() - lastDriftProbeRef.current < DRIFT_PROBE_MIN_GAP_MS) return
      lastDriftProbeRef.current = Date.now()
      void resolveFreshIfDrifted(location).then((fresh) => {
        if (cancelled || fresh === null) return
        setLocation(fresh)
        showDrift(fresh.name, alertsEnabledRef.current)
      })
    }
    const id = window.setInterval(probe, Math.max(REFRESH_RANGE.min, effective.refreshMinutes) * 60_000)
    const onVisibility = (): void => {
      if (!document.hidden) probe()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [
    effective.enabled,
    effective.locationMode,
    location,
    effective.refreshMinutes,
    showDrift,
  ])

  /** Force one fresh resolve (the effect re-runs; there is no cache to bypass). */
  const relocate = useCallback((): void => {
    setRelocateTick((n) => n + 1)
  }, [])

  return { location, locating, error, relocate, driftNotice }
}

// ── Feed ────────────────────────────────────────────────────────────────────

export interface WeatherFeedState {
  data: WeatherData | null
  status: 'loading' | 'ready' | 'error'
  error: string | null
  /** True when the shown payload is the last good snapshot of this location. */
  stale: boolean
  /** Timestamp of the last successful fetch. */
  updatedAt: number | null
  /** Force a re-fetch of the current location. */
  refresh: () => void
}

/**
 * Fetch the metric payload for `location`, silently refreshing on the
 * configured interval and degrading to the last good snapshot (flagged stale)
 * when a refresh fails.
 */
export function useWeatherFeed(options: {
  effective: WeatherConfig
  location: GeoLocation | null
}): WeatherFeedState {
  const { effective, location } = options
  const [data, setData] = useState<WeatherData | null>(null)
  const [status, setStatus] = useState<WeatherFeedState['status']>('loading')
  const [error, setError] = useState<string | null>(null)
  const [stale, setStale] = useState(false)
  const [updatedAt, setUpdatedAt] = useState<number | null>(null)
  const [tick, setTick] = useState(0)
  // Last good payload, keyed by location (metric, so a unit switch keeps it).
  const lastGoodRef = useRef<{ weather: WeatherData; key: string } | null>(null)

  useEffect(() => {
    if (!effective.enabled || location === null) return
    const controller = new AbortController()
    let cancelled = false
    const locKey = locationIdentityKey(location.latitude, location.longitude)
    const shown = lastGoodRef.current
    if (shown === null || shown.key !== locKey) {
      // No snapshot for this location yet — must not show a previous city's.
      setStatus('loading')
      setData(null)
      setStale(false)
      setError(null)
    }
    void (async () => {
      try {
        const weather = await fetchWeather(location, controller.signal)
        if (cancelled) return
        lastGoodRef.current = { weather, key: locKey }
        setData(weather)
        setUpdatedAt(Date.now())
        setError(null)
        setStale(false)
        setStatus('ready')
      } catch (err) {
        if (cancelled) return
        const message = err instanceof Error ? err.message : String(err)
        // Degrade to the cached snapshot only for the SAME location — another
        // city's snapshot would mislead more than an error.
        const cache = lastGoodRef.current
        if (cache !== null && cache.key === locKey) {
          setData(cache.weather)
          setError(message)
          setStale(true)
          setStatus('ready')
        } else {
          setData(null)
          setError(message)
          setStale(false)
          setStatus('error')
        }
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [effective.enabled, location, tick])

  // Auto-refresh on the configured interval (sanitized, always ≥ 5). A hidden
  // tab does not refresh; returning to the foreground refreshes at once instead
  // of waiting out the interval.
  useEffect(() => {
    if (!effective.enabled) return
    const id = window.setInterval(() => {
      if (!document.hidden) setTick((n) => n + 1)
    }, Math.max(REFRESH_RANGE.min, effective.refreshMinutes) * 60_000)
    const onVisibility = (): void => {
      if (!document.hidden) setTick((n) => n + 1)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [effective.refreshMinutes, effective.enabled])

  const refresh = useCallback((): void => setTick((n) => n + 1), [])
  return { data, status, error, stale, updatedAt, refresh }
}

// ── Saved cities ────────────────────────────────────────────────────────────

/** Feedback kind for notices routed out of the hook. */
export type NoticeKind = 'ok' | 'err'

export interface SavedLocationsState {
  saved: SavedLocation[]
  activeId: string | undefined
  /** Switch to a saved city (writes manual coords + activeSavedId + mode). */
  switchTo: (id: string) => void
  /** Use an arbitrary place (search result) as custom coordinates. */
  selectPlace: (place: { name: string; latitude: number; longitude: number }) => void
  /** Go back to the automatic "当前位置". */
  useCurrent: () => void
  /** Save the currently effective location (manual coords or auto cache). */
  addCurrent: () => void
  /** Save a search result without switching to it. */
  addPlace: (place: { name: string; latitude: number; longitude: number }) => void
  /** Remove a saved city (an active one also reverts to 当前位置). */
  remove: (id: string) => void
  /** Whether a coordinate pair (rounded, ~100 m) is already saved. */
  isSaved: (latitude: number, longitude: number) => boolean
  /** Transient feedback for the chip ("已收藏 广州"); null when routed to onNotice. */
  notice: string | null
}

/**
 * Write a batch as ONE namespace mutation and confirm the authority holds it, re-issuing once
 * if not. `set()`/`unset()` RESOLVE even on a Host rejection (failure is folded into a recovery
 * read), so success is read back from the snapshot; the routine refusal is the revision fence
 * (`settings/conflict`), which the re-issue clears. `mutate(ops)` is what makes a batch a batch:
 * N separate `set()` calls each carried its own fence, each validated and persisted on its own
 * (so a 5-field city switch could half-apply), and each read back a mirror the other writes had
 * not folded yet, which re-sent every field but the last.
 */
export function writeVerified(
  scope: ConfigForm<WeatherConfig>,
  fields: Array<[string, unknown]>,
  clears: string[] = [],
): Promise<boolean> {
  const ops = [
    ...fields.map(([field, value]) => ({ op: 'set' as const, path: [field], value })),
    ...clears.map((field) => ({ op: 'unset' as const, path: [field] })),
  ]
  const landed = (): boolean => {
    const current = scope.getSnapshot().value as Record<string, unknown> | undefined
    return current !== undefined
      && fields.every(([field, value]) => deepEqual(current[field], value))
      && clears.every((field) => current[field] === undefined)
  }
  // Never rejects: a throw is "did not land", which the retry re-attempts.
  const attempt = (): Promise<boolean> =>
    (ops.length === 0 ? Promise.resolve(true) : scope.mutate(ops)).then(landed, () => false)
  return attempt().then((ok) => (ok ? true : attempt()))
}

/**
 * Config write helpers honoring the ConfigForm contract: every helper reads
 * the snapshot back to report success, because `set()` RESOLVES even when the
 * Host rejected the write (the failure is folded into a recovery read).
 */
export function useConfigWriter(scope: ConfigForm<WeatherConfig>): {
  writable: () => boolean
  write: (field: string, value: unknown) => Promise<boolean>
  clear: (field: string) => Promise<boolean>
} {
  return useMemo(() => {
    return {
      writable: () => scope.getSnapshot().writable,
      write: (field: string, value: unknown): Promise<boolean> => {
        if (!scope.getSnapshot().writable) return Promise.resolve(false)
        return writeVerified(scope, [[field, value]])
      },
      clear: (field: string): Promise<boolean> => {
        if (!scope.getSnapshot().writable) return Promise.resolve(false)
        return writeVerified(scope, [], [field])
      },
    }
  }, [scope])
}

/**
 * Manage the saved-city list + active city, persisted through settings. Every
 * mutation is read back before its success notice, and `activeSavedId` is cleared
 * whenever the shown location stops being that entry (custom coords, search pick,
 * mode switch) — so chip and list can never highlight a different city.
 */
export function useSavedLocations(options: {
  scope: ConfigForm<WeatherConfig>
  effective: WeatherConfig
  /** Place the chip is showing, so 收藏当前位置 saves exactly that. */
  currentLocation?: GeoLocation | null
  onNotice?: (text: string, kind: NoticeKind) => void
}): SavedLocationsState {
  const { scope, effective, currentLocation, onNotice } = options
  const writer = useConfigWriter(scope)
  const saved = effective.savedLocations ?? EMPTY_SAVED
  const [ownNotice, setOwnNotice] = useState<string | null>(null)
  const noticeTimerRef = useRef<number | null>(null)
  // Latest list this hook wrote: two quick edits would otherwise compute from
  // the same pre-write snapshot and the second would drop the first.
  const pendingRef = useRef<SavedLocation[] | null>(null)

  // Drop the optimistic base only on an exact match (same length, same ids).
  // Identity fails because sanitizeConfig rebuilds the array every snapshot;
  // "every pending entry present" fails for a delete, whose survivors all appear
  // in the pre-write snapshot — a second delete then resurrected the first city.
  useEffect(() => {
    const pending = pendingRef.current
    if (pending === null) return
    if (pending.length === saved.length
      && pending.every((entry) => saved.some((current) => current.id === entry.id))) {
      pendingRef.current = null
    }
  }, [saved])

  const showNotice = useCallback((text: string, kind: NoticeKind = 'ok'): void => {
    if (onNotice !== undefined) {
      onNotice(text, kind)
      return
    }
    setOwnNotice(text)
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => setOwnNotice(null), 6000)
  }, [onNotice])

  useEffect(() => () => {
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
  }, [])

  const baseList = useCallback((): SavedLocation[] => pendingRef.current ?? saved, [saved])

  const isSaved = useCallback((latitude: number, longitude: number): boolean => {
    const key = placeKey(latitude, longitude)
    return baseList().some((entry) => placeKey(entry.latitude, entry.longitude) === key)
  }, [baseList])

  /** Shared guard: read-only connections reject every write silently. */
  const ensureWritable = useCallback((): boolean => {
    if (writer.writable()) return true
    showNotice('当前连接不支持修改设置（只读）', 'err')
    return false
  }, [writer, showNotice])

  /**
   * Issue several field writes as ONE namespace mutation and verify the resulting
   * snapshot — `writeVerified` re-issues once when the revision fence refused it, and
   * either every field lands or none does (see its comment for why that matters).
   */
  const commitBatch = useCallback(async (
    fields: Array<[string, unknown]>,
    clears: string[] = [],
  ): Promise<boolean> => {
    if (!ensureWritable()) return false
    return writeVerified(scope, fields, clears)
  }, [ensureWritable, scope])

  const switchTo = useCallback((id: string): void => {
    const target = baseList().find((entry) => entry.id === id)
    if (target === undefined) return
    // Coords and name first, mode/active id last: the batch publishes once as a
    // complete manual location, never "manual without coordinates".
    void commitBatch([
      ['latitude', target.latitude],
      ['longitude', target.longitude],
      ['cityName', target.name],
      ['activeSavedId', target.id],
      ['locationMode', 'manual'],
    ]).then((ok) => showNotice(ok ? `已切换到 ${target.name}` : '切换失败，请重试', ok ? 'ok' : 'err'))
  }, [baseList, commitBatch, showNotice])

  /**
   * Use an arbitrary place (search result) as custom coordinates — it is not a
   * saved city, so any previously active saved id is cleared.
   */
  const selectPlace = useCallback((place: { name: string; latitude: number; longitude: number }): void => {
    // The search result's name is remote text and the Host does not constrain
    // `cityName`, so it passes the same trust boundary as every other text field.
    const name = sanitizeText(place.name)
    if (name === undefined) {
      showNotice('地名解析失败，请重试', 'err')
      return
    }
    const fields: Array<[string, unknown]> = [
      ['latitude', place.latitude],
      ['longitude', place.longitude],
      ['cityName', name],
    ]
    if (effective.locationMode !== 'manual') fields.push(['locationMode', 'manual'])
    void commitBatch(fields, ['activeSavedId']).then((ok) => {
      if (!ok) showNotice('定位写入失败，请重试', 'err')
    })
  }, [commitBatch, effective.locationMode, showNotice])

  const useCurrent = useCallback((): void => {
    void commitBatch([['locationMode', 'auto']], ['activeSavedId']).then((ok) => {
      if (!ok) showNotice('切换失败，请重试', 'err')
    })
  }, [commitBatch, showNotice])

  const addPlace = useCallback((place: { name: string; latitude: number; longitude: number }): void => {
    if (!ensureWritable()) return
    const list = baseList()
    if (list.some((entry) => placeKey(entry.latitude, entry.longitude) === placeKey(place.latitude, place.longitude))) {
      showNotice(`${place.name} 已在收藏中`, 'err')
      return
    }
    if (list.length >= MAX_SAVED_LOCATIONS) {
      showNotice(`最多收藏 ${MAX_SAVED_LOCATIONS} 个城市`, 'err')
      return
    }
    const next = sanitizeSavedLocations([...list, { id: newSavedId(), ...place }])
    pendingRef.current = next
    void writer.write('savedLocations', next).then((ok) => {
      if (ok) {
        showNotice(`已收藏 ${place.name}`)
      } else {
        pendingRef.current = null
        showNotice('收藏失败，请重试', 'err')
      }
    })
  }, [baseList, ensureWritable, writer, showNotice])

  const addCurrent = useCallback((): void => {
    if (!ensureWritable()) return
    if (effective.locationMode === 'manual') {
      if (effective.latitude === undefined || effective.longitude === undefined || effective.cityName === undefined) {
        showNotice('请先填写完整的坐标与显示名称', 'err')
        return
      }
      const place = {
        name: manualDisplayName(effective.cityName),
        latitude: effective.latitude,
        longitude: effective.longitude,
      }
      if (place.name === CURRENT_LOCATION_LABEL) {
        showNotice('地名尚未解析，请稍后再试', 'err')
        return
      }
      addPlace(place)
      return
    }
    // Auto mode: save what the chip is showing. No cache is consulted, so the
    // settings page (which has no chip) measures once for this explicit click.
    const toPlace = (loc: GeoLocation): { name: string; latitude: number; longitude: number } | null => {
      const name = manualDisplayName(loc.name)
      if (name === CURRENT_LOCATION_LABEL) return null
      return { name, latitude: loc.latitude, longitude: loc.longitude }
    }
    if (currentLocation !== undefined && currentLocation !== null) {
      const place = toPlace(currentLocation)
      if (place === null) {
        showNotice('地名尚未解析，请稍后再试', 'err')
        return
      }
      addPlace(place)
      return
    }
    showNotice('正在定位…')
    void resolveAutoLocation()
      .then((loc) => {
        const place = toPlace(loc)
        if (place === null) {
          showNotice('地名尚未解析，请稍后再试', 'err')
          return
        }
        addPlace(place)
      })
      .catch(() => showNotice('定位失败，请稍后再试', 'err'))
  }, [effective, currentLocation, addPlace, ensureWritable, showNotice])

  const remove = useCallback((id: string): void => {
    if (!ensureWritable()) return
    const next = baseList().filter((entry) => entry.id !== id)
    const removingActive = effective.activeSavedId === id
    pendingRef.current = next
    // Deleting the active city reverts to auto, so the UI never shows a city
    // that is no longer in the list.
    const fields: Array<[string, unknown]> = [['savedLocations', next]]
    if (removingActive) fields.push(['locationMode', 'auto'])
    void commitBatch(fields, removingActive ? ['activeSavedId'] : []).then((ok) => {
      if (!ok) {
        pendingRef.current = null
        showNotice('删除失败，请重试', 'err')
      }
    })
  }, [baseList, ensureWritable, commitBatch, effective.activeSavedId, showNotice])

  return {
    saved,
    activeId: effective.activeSavedId,
    switchTo,
    selectPlace,
    useCurrent,
    addCurrent,
    addPlace,
    remove,
    isSaved,
    notice: onNotice !== undefined ? null : ownNotice,
  }
}

// ── Notifications: severe weather ────────────────────────────────────────────

/**
 * Notify on severe-weather alerts, at most once per combination per hour (4 h
 * for `*-soon`), plus the rain-soon reminder. Needs notification permission; the
 * dedupe map is per page lifetime, so a reload can notify again.
 */
export function useWeatherNotifications(options: {
  effective: WeatherConfig
  data: WeatherData | null
  location: GeoLocation | null
  placeName: string
  /** True when `data` is a stale snapshot (last refresh failed). */
  stale: boolean
}): void {
  const { effective, data, location, placeName, stale } = options
  const notifiedAt = useRef(new Map<string, number>())

  useEffect(() => {
    if (!effective.alertsEnabled || data === null) return
    // The payload must belong to the location we are about to name in it.
    if (!payloadMatchesLocation(data, location)) return
    // Never notify from a stale snapshot — its conditions may have changed.
    if (stale) return
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const fmtLocal = (value: number): string => tempText(value, effective.units)
    const windFmtLocal = (kmh: number): string => windText(kmh, effective.units)
    const alerts = evaluateAlerts(data, fmtLocal, windFmtLocal)
    // Rain-soon notification: expected to start within the hour and not
    // already falling. Display-side only otherwise — never a banner/alert badge.
    const rain = data.rainSoon
    if (rain !== undefined && !rain.rainingNow && rain.onsetMinutes !== undefined && rain.onsetMinutes <= 60) {
      alerts.push({
        key: 'rain-soon',
        level: 'warning',
        title: '即将降雨',
        detail: `预计 ${rainOnsetRounded(rain.onsetMinutes)} 分钟后开始下雨，出门记得带伞`,
      })
    }
    if (alerts.length === 0) return
    const key = alerts.map((alert) => alert.key).sort().join('+')
    const now = Date.now()
    const dedupeMs = key.includes('-soon') ? 4 * 60 * 60_000 : 60 * 60_000
    const last = notifiedAt.current.get(key)
    if (last !== undefined && now - last < dedupeMs) return
    try {
      new Notification(`⚠ ${placeName} 天气提醒`, {
        body: alerts.map((alert) => `${alert.title}：${alert.detail}`).join('；'),
        tag: `dsh-weather-${key}`,
      })
    } catch {
      // Construction can throw in restricted contexts — return WITHOUT recording,
      // so the alert retries instead of being suppressed by an unseen notice.
      return
    }
    // Record only after a notice was shown. Evict the oldest key (insertion
    // order) rather than clearing wholesale, which re-arms every combination
    // mid-storm.
    if (notifiedAt.current.size >= NOTIFY_DEDUPE_MAX) {
      const oldest = notifiedAt.current.keys().next().value
      if (oldest !== undefined) notifiedAt.current.delete(oldest)
    }
    notifiedAt.current.set(key, now)
  }, [data, location, effective.alertsEnabled, effective.units, placeName, stale])
}


// ── Tab title ───────────────────────────────────────────────────────────────

/**
 * Show the weather in the tab title (`☀️ 26° 广州 — 应用标题`). `document.title`
 * is shared with the host (rewritten on session rename/switch), so each run
 * re-samples the base: a title that is neither ours nor our prefix is a host
 * value. Restore only while the title still equals what we wrote.
 */
export function useTabTitle(options: {
  effective: WeatherConfig
  data: WeatherData | null
  /** Chip status as the bar computes it (`locating` included). */
  status: 'loading' | 'ready' | 'error' | 'locating'
  /** The location `data` was fetched for, so the name is never paired with another place's payload. */
  location: GeoLocation | null
  placeName: string
}): void {
  const { effective, data, status, location, placeName } = options
  const baseTitleRef = useRef<string | null>(null)
  const lastWrittenRef = useRef<string | null>(null)

  useEffect(() => () => {
    if (baseTitleRef.current !== null
      && lastWrittenRef.current !== null
      && document.title === lastWrittenRef.current) {
      document.title = baseTitleRef.current
    }
    lastWrittenRef.current = null
  }, [])

  useEffect(() => {
    const ours = lastWrittenRef.current
    if (!effective.enabled) {
      if (baseTitleRef.current !== null && ours !== null && document.title === ours) {
        document.title = baseTitleRef.current
      }
      lastWrittenRef.current = null
      return
    }
    if (data === null) {
      if (status === 'error' && baseTitleRef.current !== null && ours !== null && document.title === ours) {
        document.title = baseTitleRef.current
        lastWrittenRef.current = null
      }
      return
    }
    // The name shown in the title comes from config, which a city switch updates a
    // commit BEFORE the matching payload arrives: without this gate the tab announced
    // `<new city> <old city's temperature>` for as long as the fetch took.
    if (!payloadMatchesLocation(data, location)) return
    const current = document.title
    if (baseTitleRef.current === null || (current !== ours && !TITLE_PREFIX_RE.test(current))) {
      // Host value (or first sample): strip any leftover prefix, then adopt.
      const match = current.match(TITLE_PREFIX_RE)
      baseTitleRef.current = match !== null ? current.slice(match[0].length) : current
    }
    // Same source as the bar's own description line — the measured evidence, not the
    // weather code. Reading the code here let the tab announce 「🌦️ 毛毛雨」 for an hour the
    // bar was calling 「小雨」, off one and the same reading.
    const sky = describeSky(skyEvidenceOf(data.current, data.air))
    // Label rides with the emoji: 🌧 alone spans 小雨 through 中雨.
    const title = `${glyphEmoji(sky.glyph)} ${sky.label} ${tempText(data.current.temperature, effective.units)} ${placeName} — ${baseTitleRef.current ?? current}`
    if (document.title !== title) document.title = title
    lastWrittenRef.current = title
  }, [data, effective.enabled, effective.units, location, placeName, status])
}

// ── Day detail ──────────────────────────────────────────────────────────────

export interface DayDetailState {
  /** Date currently opened (`YYYY-MM-DD`), or null when the popover is on the normal view. */
  date: string | null
  detail: DayDetail | null
  error: string | null
  open: (date: string) => void
  close: () => void
  /** Re-fetch the opened date after a failure (bypasses the cache). */
  retry: () => void
}

/**
 * Location identity key — the detail request only counts for the same city.
 * `null` in, `null` out, so callers can compare "no location" without a branch.
 */
function locationKey(location: GeoLocation | null): string | null {
  return location === null ? null : locationIdentityKey(location.latitude, location.longitude)
}

/**
 * Fetch the hourly detail for one forecast day on demand. The request is tagged
 * with its city, so switching cities closes the view without firing an "old date,
 * new city" request and aborts the in-flight one; re-opening reuses the cache.
 */
export function useDayDetail(location: GeoLocation | null): DayDetailState {
  const [request, setRequest] = useState<{ date: string; key: string; nonce: number } | null>(null)
  const [detail, setDetail] = useState<DayDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  // `${cityKey}|${date}` → payload, so flipping between dates does not re-request.
  const cacheRef = useRef(new Map<string, DayDetail>())
  const currentKey = locationKey(location)
  const active = request !== null && currentKey !== null && request.key === currentKey

  useEffect(() => {
    if (request === null || location === null) return
    // Another city's view: the payload must not be requested at all.
    if (locationKey(location) !== request.key) return
    const cacheId = `${request.key}|${request.date}`
    const cached = request.nonce === 0 ? cacheRef.current.get(cacheId) : undefined
    if (cached !== undefined) {
      setDetail(cached)
      setError(null)
      return
    }
    const controller = new AbortController()
    let cancelled = false
    setError(null)
    setDetail(null)
    void fetchDayDetail(location, request.date, controller.signal)
      .then((result) => {
        if (cancelled) return
        cacheRef.current.set(cacheId, result)
        setDetail(result)
      })
      .catch((err) => {
        // An aborted request is a superseded view, not a user-facing failure.
        if (cancelled || controller.signal.aborted) return
        setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [request, location])

  const open = useCallback((next: string): void => {
    const key = locationKey(location)
    if (key === null) return
    setRequest((prev) => (
      prev !== null && prev.key === key && prev.date === next && prev.nonce === 0
        ? prev
        : { date: next, key, nonce: 0 }
    ))
  }, [location])

  const close = useCallback((): void => {
    setRequest(null)
    setDetail(null)
    setError(null)
  }, [])

  const retry = useCallback((): void => {
    setRequest((prev) => (prev === null ? null : { ...prev, nonce: prev.nonce + 1 }))
  }, [])

  return {
    date: active && request !== null ? request.date : null,
    detail: active ? detail : null,
    error: active ? error : null,
    open,
    close,
    retry,
  }
}
