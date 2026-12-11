import { reactive, ref, watch } from 'vue'
import {
  allProviders,
  searchProviders,
  invokeProvider,
  notify,
  pluginState,
  registerHostHooks,
  type ProviderHandle
} from '../plugin/manager'
import { settingsState, updateSettings } from '../settings'
import {
  seekBackgroundAudio,
  startBackgroundAudio,
  stopBackgroundAudio,
  syncBackgroundAudio,
  syncBackgroundLyrics,
  syncBackgroundProgress
} from '../native/backgroundAudio'
import {
  clearNativePlaybackActive,
  loadNativePlayer,
  markNativePlaybackActive,
  nativePlayerAvailable,
  nativePlayerCrashGuardActive,
  onNativePlayerEnded,
  onNativePlayerError,
  onNativePlayerProgress,
  onNativePlayerState,
  pauseNativePlayer,
  playNativePlayer,
  seekNativePlayer,
  setNativePlayerRate,
  setNativePlayerVolume,
  stopNativePlayer
} from '../native/nativePlayer'
import { toTrack, type Track } from '../track'
import { safeArtworkUrl } from '../artwork'
import { matchCloudLyrics } from '../lyrics/cloud'
import { normalizeTimedWords, type TimedLyricWord } from '../lyrics/timeline'
import { prepareTrackSource, preloadTrackSource, providerForTrack, trackQualityCandidates } from './source'
import {
  cleanupPlaybackPreferences,
  isQualityCoolingDown,
  isSourceCoolingDown,
  notePlaybackFailure,
  notePlaybackSuccess,
  preferredQualityFor,
  recordingKey
} from './sourcePreference'
import { localUrlFor } from '../downloads'
import { cachedAudioUrl } from '../cache/audioCache'
import { logEvent } from '../logs'
import { idb } from '../storage/idb'
import { isWebDavTrack } from '../sync/webdavMedia'
import { qualityLabel } from '../quality'
import { sourcesOf, sameRecording, sourceKey, sourceLabel, trackKey, withSources } from '../trackGrouping'

export type { Track } from '../track'
export { toTrack }

type PlayMode = 'order' | 'repeat-all' | 'repeat-one' | 'shuffle'

export interface LyricLine {
  startTimeMs: number
  endTimeMs?: number
  text: string
  translation?: string
  /** 逐字时间：有它歌词才能按字变色，没有就只能整行切换。 */
  words?: TimedLyricWord[]
}

export const playerState = reactive({
  ready: false,
  sleepEndAt: 0,
  sleepAtTrackEnd: false,
  queue: [] as Track[],
  index: -1,
  playing: false,
  loading: false,
  currentTime: 0,
  duration: 0,
  volume: 1,
  mode: 'repeat-all' as PlayMode,
  quality: '',
  resolvedQuality: '',
  lyrics: [] as LyricLine[],
  lyricsLoading: false,
  lyricSource: '',
  activeLyric: -1,
  error: ''
})

let audio: HTMLAudioElement | null = null
let resolveToken = 0
let playbackController: AbortController | null = null
let startPending = false
/**
 * 新音源已经设进 <audio>、但它的 metadata 还没到时为 true。
 *
 * 这段时间里 audio.currentTime 还停在上一首的位置（Chrome 在 metadata 到达前
 * 不会把时间轴切过去），谁读它谁就拿到旧进度：时钟会把旧位置写回 playerState，
 * 随后的 loadedmetadata 又拿这个旧位置去 seek，于是新歌一开口就从旧歌的进度开始。
 * 所以加载期间一律不读也不写进度，只认 startPlayback 给的目标位置。
 */
let awaitingLoad = false
let pendingStartSeek = 0
let reloadRequired = false
let intentionalPause = false
let autoResumeAttempts = 0
let autoResumeTimer: ReturnType<typeof setTimeout> | null = null
let releaseAttachedSource: (() => void) | undefined
let saveTimer: ReturnType<typeof setTimeout> | null = null
let wakeLock: any = null
let lastProgressSync = 0
let loadTimer: ReturnType<typeof setTimeout> | null = null
/** 连续自动跳歌次数；整队列表都不可播时停下，避免一首接一首无限循环。 */
let failureSkipCount = 0

const RESOLVE_TIMEOUT_MS = 5_000
const PLAY_READY_TIMEOUT_MS = 9_000
const LAST_QUALITY_TIMEOUT_MS = 25_000
const WEBDAV_TIMEOUT_MS = 60_000
const PRELOAD_TTL_MS = 120_000
const FALLBACK_CACHE_TTL_MS = 15 * 60_000

interface ResolvedSource {
  url: string
  fallbackUrl: string
  quality?: string
  headers?: Record<string, string>
  /** Preloaded URL only: headers/cache/proxy are applied when playback actually starts. */
  raw?: boolean
  release?: () => void
}

interface PreloadedSource extends ResolvedSource {
  key: string
  quality: string
  expiresAt: number
}

let nativePlayerActive = false
let nativePlayerCheck: Promise<boolean> | null = null
let nativeCrashGuardLogged = false
let preloadedNext: PreloadedSource | null = null
let preloadController: AbortController | null = null
let preloadAttemptedKey = ''
const fallbackCache = new Map<string, { value: Track | null; at: number }>()

function clearLoadTimer(): void {
  if (loadTimer) {
    clearTimeout(loadTimer)
    loadTimer = null
  }
}

/** Stops the shared audio element and drops its current source. */
function detachAudioSource(): void {
  if (nativePlayerActive) void stopNativeIfActive()
  if (!audio) return
  intentionalPause = true
  awaitingLoad = false
  audio.pause()
  audio.removeAttribute('src')
  audio.load()
  releasePlaybackSource()
}

/** Cancels an in-flight start when the user presses pause before it begins. */
function scheduleMixResume(): void {
  if (!settingsState.allowAudioMix || autoResumeAttempts >= 2 || !audio) return
  if (autoResumeTimer) clearTimeout(autoResumeTimer)
  autoResumeAttempts += 1
  autoResumeTimer = setTimeout(() => {
    autoResumeTimer = null
    if (!settingsState.allowAudioMix || intentionalPause || !audio || audio.ended || !audio.paused) return
    logEvent('warn', 'PLAYER', '混音模式：系统暂停了音频，尝试恢复', `第 ${autoResumeAttempts} 次`)
    void audio.play().catch(() => undefined)
  }, 350)
}

function cancelPendingStart(): boolean {
  if (!startPending) return false
  intentionalPause = true
  startPending = false
  resolveToken += 1
  playbackController?.abort(); playbackController = null
  clearLoadTimer()
  playerState.loading = false
  playerState.playing = false
  // Drop the previous track's source as well: otherwise pressing play again
  // would resume the old song while the UI already shows the new one.
  detachAudioSource()
  playerState.currentTime = pendingStartSeek
  const track = currentTrack()
  playerState.duration = track?.durationMs ? track.durationMs / 1000 : 0
  return true
}

async function syncWakeLock(): Promise<void> {
  try {
    const wanted = settingsState.keepScreenOn && playerState.playing
    if (wanted && !wakeLock && 'wakeLock' in navigator) {
      wakeLock = await (navigator as any).wakeLock.request('screen')
      wakeLock.addEventListener?.('release', () => {
        wakeLock = null
      })
    } else if (!wanted && wakeLock) {
      await wakeLock.release()
      wakeLock = null
    }
  } catch {}
}

document.addEventListener?.('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    savePlaybackState()
    clearPreloadedNext()
  } else if (playerState.playing) {
    // 后台时 rAF 停摆，回到前台重新校准时基再把歌词接上。
    startClock()
    void syncWakeLock()
  }
})
window.addEventListener?.('pagehide', () => {
  savePlaybackState()
  clearNativePlaybackActive()
})

const STORAGE_KEY = 'ceru.player.v1'

export function currentTrack(): Track | undefined {
  return playerState.queue[playerState.index]
}

function currentPlaybackId(): string {
  const track = currentTrack()
  return track ? trackKey(track) : ''
}

function isCurrentNativeId(id: string): boolean {
  return Boolean(id) && id === currentPlaybackId()
}

function clearPreloadedNext(): void {
  preloadController?.abort()
  preloadController = null
  const source = preloadedNext
  preloadedNext = null
  source?.release?.()
}

function consumePreloaded(track: Track, quality: string): PreloadedSource | null {
  const source = preloadedNext
  if (!source || source.key !== trackKey(track) || source.expiresAt < Date.now()) {
    clearPreloadedNext()
    return null
  }
  if (quality && source.quality && source.quality !== quality) {
    clearPreloadedNext()
    return null
  }
  preloadedNext = null
  preloadController?.abort()
  preloadController = null
  return source
}

async function syncNativeWakeLock(): Promise<void> {
  await syncWakeLock()
}

async function ensureNativePlayer(): Promise<boolean> {
  if (!settingsState.useNativePlayer) {
    nativePlayerActive = false
    return false
  }
  if (nativePlayerCrashGuardActive()) {
    settingsState.useNativePlayer = false
    nativePlayerActive = false
    if (!nativeCrashGuardLogged) {
      nativeCrashGuardLogged = true
      logEvent(
        'warn',
        'PLAYER',
        '上次原生播放未正常结束，已临时禁用原生播放器 24 小时',
        '请查看 logcat 中 NativePlayer / AndroidRuntime 的崩溃栈'
      )
    }
    return false
  }
  if (!nativePlayerCheck) {
    nativePlayerCheck = nativePlayerAvailable()
      .then(async (available) => {
        if (!available) return false
        await Promise.all([
          onNativePlayerState((state) => {
            if (!isCurrentNativeId(state.id)) return
            playerState.playing = Boolean(state.playing)
            playerState.loading = Boolean(state.loading)
            if (Number.isFinite(state.durationMs)) playerState.duration = state.durationMs / 1000
            if (Number.isFinite(state.positionMs)) playerState.currentTime = clampMediaTime(state.positionMs / 1000)
            if (state.playing) playerState.error = ''
            updateActiveLyric()
            const track = currentTrack()
            if (track) {
              syncBackgroundAudio(track, state.playing, state.positionMs, state.durationMs)
              updatePositionState()
              void syncNativeWakeLock()
            }
          }),
          onNativePlayerProgress((progress) => {
            if (!isCurrentNativeId(progress.id) || !playerState.playing) return
            if (Number.isFinite(progress.durationMs)) playerState.duration = progress.durationMs / 1000
            if (Number.isFinite(progress.positionMs)) playerState.currentTime = clampMediaTime(progress.positionMs / 1000)
            updateActiveLyric()
            updatePositionState()
            maybePreloadNext()
            const now = Date.now()
            if (now - lastProgressSync > 3000) {
              lastProgressSync = now
              syncBackgroundProgress(progress.positionMs, progress.durationMs)
              persist()
            }
          }),
          onNativePlayerError((error) => {
            if (!isCurrentNativeId(error.id)) return
            const track = currentTrack()
            if (!track) return
            void recoverFromFailure(
              track,
              new Error(error.message || '原生播放器播放失败'),
              resolveToken,
              new Set([sourceKey(track)]),
              new Set(),
              playerState.currentTime,
              true
            ).catch(() => undefined)
          }),
          onNativePlayerEnded((payload) => {
            if (!isCurrentNativeId(payload.id)) return
            void handleEnded()
          })
        ])
        return true
      })
      .catch((error) => {
        logEvent(
          'warn',
          'PLAYER',
          '原生播放器不可用，已回退 WebView 播放',
          error instanceof Error ? error.message : String(error)
        )
        return false
      })
  }
  nativePlayerActive = await nativePlayerCheck
  if (!nativePlayerActive) settingsState.useNativePlayer = false
  return nativePlayerActive
}

async function stopNativeIfActive(): Promise<void> {
  clearNativePlaybackActive()
  if (!nativePlayerActive) return
  try {
    await stopNativePlayer()
  } catch {}
}

/**
 * 设置里切换「岛歌词兼容」后，让原生按新开关重算媒体标题。
 * 播放中靠进度同步就能生效，这里补的是暂停状态下的那一次。
 */
export function refreshBackgroundMetadata(): void {
  const track = currentTrack()
  if (!track) return
  syncBackgroundAudio(
    track,
    playerState.playing,
    playerState.currentTime * 1000,
    playerState.duration * 1000
  )
}

function writePlayerState(): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        queue: playerState.queue,
        index: playerState.index,
        volume: playerState.volume,
        mode: playerState.mode,
        quality: playerState.quality,
        currentTime: playerState.currentTime
      })
    )
  } catch {}
}

function persist(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(writePlayerState, 300)
}

/** Writes the current position immediately, e.g. before backgrounding or exiting. */
export function savePlaybackState(): void {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  // timeupdate can be throttled in the background; read the element directly.
  if (
    audio &&
    !nativePlayerActive &&
    !startPending &&
    !awaitingLoad &&
    audio.getAttribute('src') &&
    Number.isFinite(audio.currentTime)
  ) {
    playerState.currentTime = audio.currentTime
  }
  writePlayerState()
}

export function restorePlayer(): void {
  try {
    cleanupPlaybackPreferences()
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const saved = JSON.parse(raw)
    if (Array.isArray(saved.queue)) playerState.queue = saved.queue
    if (Number.isInteger(saved.index)) playerState.index = saved.index
    playerState.index = playerState.queue.length
      ? Math.max(0, Math.min(playerState.index, playerState.queue.length - 1))
      : -1
    if (Number.isFinite(saved.volume)) playerState.volume = saved.volume
    if (saved.mode) playerState.mode = saved.mode
    playerState.quality = settingsState.quality
    if (Number.isFinite(saved.currentTime)) playerState.currentTime = saved.currentTime
    playerState.loading = false
    playerState.playing = false
    playerState.error = ''
    intentionalPause = true
    audio!.volume = playerState.volume
    // The previous audio source does not survive a restart; make sure an old
    // play() cannot leave the UI spinning on an empty element.
    audio!.pause()
    audio!.removeAttribute('src')
    audio!.load()
    awaitingLoad = false
    if (currentTrack()) {
      attachMediaSession(currentTrack()!)
      void loadLyrics(currentTrack()!)
    }
  } catch {}
}

let clockRaf: number | null = null
let clockBaseMedia = 0
let clockBaseAt = 0

function clockRate(): number {
  const rate = Number(audio?.playbackRate)
  return Number.isFinite(rate) && rate > 0 ? rate : 1
}

function clampMediaTime(value: number): number {
  const duration = playerState.duration
  return Math.max(0, duration > 0 ? Math.min(value, duration) : value)
}

/**
 * 用本地单调时钟推进播放位置，只在真实漂移/拖动时回到 audio.currentTime。
 * 不能用 timeupdate 直接覆盖 currentTime：WebView 的该事件约 250ms 一次，
 * 每次都回写会让歌词出现“跳一下、停一下”的锯齿，倍速时更明显。
 */
function smoothMediaTime(media: number, now: number): number {
  if (!clockBaseAt) {
    clockBaseMedia = media
    clockBaseAt = now
    return media
  }
  const predicted = clockBaseMedia + ((now - clockBaseAt) / 1000) * clockRate()
  const drift = media - predicted
  // 4Hz 的 currentTime 步进本身约 250ms；只修正真正的 seek/卡顿。
  if (drift > 0.12 || drift < -0.45) {
    clockBaseMedia = media
    clockBaseAt = now
    return media
  }
  return predicted
}

function applyMediaClock(media: number): void {
  playerState.currentTime = clampMediaTime(smoothMediaTime(media, performance.now()))
}

/**
 * 逐帧推进歌词时钟。
 *
 * `timeupdate` 只有约 4Hz，直接拿它画逐字变色会一格一格跳、最多落后 250ms；
 * 这里改成每帧读 audio.currentTime，并在两次变化之间按 playbackRate 补间
 * （部分 WebView 把 currentTime 也按 250ms 步进）。
 */
function tickClock(): void {
  clockRaf = null
  if (!audio || nativePlayerActive || !playerState.playing) return
  const now = performance.now()
  if (awaitingLoad) {
    // 新音源还没就位：audio.currentTime 仍是上一首的位置，别写回界面。
    updateActiveLyric()
    clockRaf = requestAnimationFrame(tickClock)
    return
  }
  const media = Number.isFinite(audio.currentTime) ? audio.currentTime : clockBaseMedia
  playerState.currentTime = clampMediaTime(smoothMediaTime(media, now))
  updateActiveLyric()
  maybePreloadNext()
  clockRaf = requestAnimationFrame(tickClock)
}

function startClock(): void {
  resetClock()
  if (nativePlayerActive || clockRaf !== null) return
  clockRaf = requestAnimationFrame(tickClock)
}

function stopClock(): void {
  if (clockRaf !== null) cancelAnimationFrame(clockRaf)
  clockRaf = null
  resetClock()
}

function resetClock(): void {
  clockBaseMedia = Number.isFinite(audio?.currentTime) ? audio!.currentTime : playerState.currentTime
  clockBaseAt = performance.now()
}

export function initPlayer(): void {
  if (audio) return
  audio = new Audio()
  audio.preload = 'auto'
  audio.volume = playerState.volume
  applyPlaybackRate()
  audio.addEventListener('play', () => {
    playerState.playing = true
    startClock()
    void syncWakeLock()
    const track = currentTrack()
    if (track) {
      const position = Number.isFinite(audio!.currentTime) ? audio!.currentTime : playerState.currentTime
      syncBackgroundAudio(track, true, position * 1000, playerState.duration * 1000)
    }
  })
  audio.addEventListener('pause', () => {
    const wasPlaying = playerState.playing
    playerState.playing = false
    if (Number.isFinite(audio!.currentTime)) playerState.currentTime = audio!.currentTime
    stopClock()
    persist()
    void syncWakeLock()
    const track = currentTrack()
    if (track) {
      const position = Number.isFinite(audio!.currentTime) ? audio!.currentTime : playerState.currentTime
      syncBackgroundAudio(track, false, position * 1000, playerState.duration * 1000)
    }
    if (wasPlaying && !intentionalPause && settingsState.allowAudioMix && !audio!.ended &&
        !startPending && !awaitingLoad && audio!.getAttribute('src')) scheduleMixResume()
  })
  audio.addEventListener('timeupdate', () => {
    // Ignore progress from the previous track while a new source is loading.
    if (!audio || startPending || awaitingLoad || !audio.getAttribute('src')) return
    if (playerState.playing) applyMediaClock(audio.currentTime)
    else playerState.currentTime = audio.currentTime
    // 暂停/后台时 rAF 时钟不跑，这里补一次高亮，保证 seek 后歌词立刻跟上。
    updateActiveLyric()
    updatePositionState()
    const now = Date.now()
    if (playerState.playing && now - lastProgressSync > 3000) {
      lastProgressSync = now
      syncBackgroundProgress(playerState.currentTime * 1000, playerState.duration * 1000)
      // Remember the position so an app restart can resume near where it stopped.
      persist()
    }
  })
  audio.addEventListener('seeking', resetClock)
  audio.addEventListener('seeked', resetClock)
  audio.addEventListener('ratechange', resetClock)
  audio.addEventListener('durationchange', () => {
    if (!audio || awaitingLoad) return
    playerState.duration = Number.isFinite(audio.duration) ? audio.duration : playerState.duration
  })
  audio.addEventListener('loadedmetadata', () => {
    if (!audio) return
    playerState.duration = Number.isFinite(audio.duration)
      ? audio.duration
      : currentTrack()?.durationMs
        ? currentTrack()!.durationMs / 1000
        : 0
  })
  audio.addEventListener('waiting', () => {
    // 缓冲时冻结歌词时钟，恢复播放后再校准，避免歌词跑到声音前面。
    stopClock()
    resetClock()
    playerState.loading = true
  })
  audio.addEventListener('playing', () => {
    startClock()
    clearLoadTimer()
    playerState.loading = false
    playerState.error = ''
  })
  audio.addEventListener('canplay', () => {
    clearLoadTimer()
    playerState.loading = false
  })
  audio.addEventListener('ended', () => {
    stopClock()
    void handleEnded()
  })
  audio.addEventListener('error', () => {
    awaitingLoad = false
    playerState.loading = false
    if (!audio?.src || startPending) return
    const track = currentTrack()
    if (track && !playerState.quality && track.pluginId !== 'local' && !isWebDavTrack(track)) {
      try {
        const choices = trackQualityCandidates(track)
        const used = choices.indexOf(playerState.resolvedQuality || undefined)
        const lower = (used >= 0 ? choices.slice(used + 1) : [])
          .filter((q): q is string => Boolean(q) && !isQualityCoolingDown(track, q || ''))
        if (lower.length) {
          void startPlayback(track, playerState.currentTime, true, lower).catch(() => {})
          return
        }
      } catch { /* The owning source may have been disabled meanwhile. */ }
    }
    const message = '音频加载失败，请尝试切换音质或音源'
    if (track) {
      const detail = audio?.error
        ? `MediaError code=${audio.error.code} ${audio.error.message || ''}`
        : ''
      void recoverFromFailure(
        track,
        new Error(detail ? `${message}（${detail}）` : message),
        resolveToken,
        new Set([sourceKey(track)]),
        new Set(),
        playerState.currentTime,
        true
      ).catch(() => {})
      return
    }
    playerState.error = message
    playerState.playing = false
    logEvent(
      'error',
      'PLAYER',
      playerState.error,
      audio?.error ? `MediaError code=${audio.error.code} ${audio.error.message || ''}` : ''
    )
  })
  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', () => void resume())
    navigator.mediaSession.setActionHandler('pause', () => pause())
    navigator.mediaSession.setActionHandler('nexttrack', () => void next())
    navigator.mediaSession.setActionHandler('previoustrack', () => void previous())
    navigator.mediaSession.setActionHandler('seekto', (details) => {
      if (typeof details.seekTime === 'number') seek(details.seekTime)
    })
  }
  playerState.ready = true
}

/** Applies the configured playback speed to the shared audio element. */
export function applyPlaybackRate(): void {
  const rate = Math.max(0.5, Math.min(2, Number(settingsState.playbackRate) || 1))
  if (nativePlayerActive) void setNativePlayerRate(rate).catch(() => undefined)
  if (!audio) return
  try {
    audio.playbackRate = rate
    ;(audio as any).preservesPitch = true
  } catch {}
  resetClock()
}

function updatePositionState(): void {
  if (!('mediaSession' in navigator)) return
  try {
    const duration = nativePlayerActive ? playerState.duration : audio?.duration || 0
    const position = nativePlayerActive ? playerState.currentTime : audio?.currentTime || 0
    const rate = nativePlayerActive ? Number(settingsState.playbackRate) || 1 : audio?.playbackRate || 1
    if (Number.isFinite(duration) && duration > 0) {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: rate,
        position: Math.min(position, duration)
      })
    }
  } catch {}
}

watch(() => currentTrack()?.artwork, () => {
  const track = currentTrack()
  if (track) { attachMediaSession(track); syncBackgroundAudio(track, playerState.playing, playerState.currentTime * 1000, playerState.duration * 1000) }
})

watch(() => settingsState.allowAudioMix, refreshBackgroundMetadata)

function attachMediaSession(track: Track): void {
  if (!('mediaSession' in navigator)) return
  try {
    const artworkUrl = absoluteArtwork(safeArtworkUrl(track.artwork, 300))
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album,
      artwork: artworkUrl ? [{ src: artworkUrl, sizes: '300x300', type: 'image/png' }] : []
    })
    navigator.mediaSession.playbackState = playerState.playing ? 'playing' : 'paused'
  } catch {}
}

function absoluteArtwork(url: string): string {
  if (!url) return ''
  if (/^https?:|^data:|^blob:/.test(url)) return url
  return new URL(url, location.href).href
}

async function finalizeResolvedSource(
  track: Track,
  source: ResolvedSource,
  quality = '',
  signal?: AbortSignal
): Promise<ResolvedSource> {
  let prepared: ResolvedSource = source
  if (source.headers && Object.keys(source.headers).length) {
    const result = await prepareTrackSource(source, signal)
    prepared = { ...result, fallbackUrl: source.fallbackUrl, quality: source.quality || quality }
  }
  signal?.throwIfAborted()
  const remote = prepared.url
  const resolvedQuality = prepared.quality || quality || ''
  playerState.resolvedQuality = resolvedQuality
  // 本机音乐已经是 127.0.0.1 直出，再套一层缓存代理没有意义，还会白占磁盘。
  if (prepared.release || track.pluginId === 'local' || !settingsState.playbackCache) {
    return { url: remote, fallbackUrl: '', quality: resolvedQuality, release: prepared.release }
  }
  const cached = await cachedAudioUrl(remote)
  return { url: cached, fallbackUrl: cached === remote ? '' : remote, quality: resolvedQuality }
}

async function resolvePlaybackUrls(
  track: Track,
  quality = playerState.quality,
  signal?: AbortSignal,
  preload = false
): Promise<ResolvedSource> {
  const local = localUrlFor(track)
  if (local) {
    playerState.resolvedQuality = 'local'
    return { url: local, fallbackUrl: '', quality: 'local' }
  }
  const source = await preloadTrackSource(track, quality, signal)
  if (signal?.aborted) source.release?.()
  signal?.throwIfAborted()
  const resolved = {
    url: source.url,
    fallbackUrl: '',
    quality: source.quality || quality || '',
    headers: source.headers,
    release: source.release,
    raw: preload
  }
  if (preload) return resolved
  return finalizeResolvedSource(track, resolved, quality, signal)
}

function releasePlaybackSource(): void {
  const release = releaseAttachedSource
  releaseAttachedSource = undefined
  release?.()
}

function fallbackProviders(): ProviderHandle[] {
  const capable = (p: ProviderHandle) =>
    p.methods.includes('tracks.search') && p.methods.includes('tracks.resolve')
  const primary = searchProviders().filter(capable)
  const all = allProviders(true).filter(capable)
  return [...primary, ...all.filter((p) => !primary.some((q) => sourceKey(p) === sourceKey(q)))]
}

async function searchProviderForFallback(provider: ProviderHandle, track: Track): Promise<Track | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 6_000)
  const queries = [
    `${track.title} ${track.artist}`.trim(),
    track.title
  ].filter(Boolean)
  try {
    for (const query of queries) {
      try {
        const page = await invokeProvider(
          provider,
          'tracks.search',
          [{ query, kinds: ['track'], filters: {}, limit: 10 }],
          controller.signal
        )
        const candidate = (page?.items || [])
          .filter((item: any) => item?.ref?.kind === 'track')
          .map((item: any) => toTrack(item, provider))
          .find((item: Track) => sameRecording(track, item))
        if (candidate) return candidate
      } catch {
        // Try the shorter query before giving up on this provider.
      }
    }
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** All running sources are eligible; exact recording checks prevent unrelated covers being substituted. */
async function findFallbackTrack(track: Track, attempted: Set<string>, searched: Set<string>): Promise<Track | null> {
  if (!settingsState.autoSourceFallback) return null
  const key = recordingKey(track)
  const cached = fallbackCache.get(key)
  if (cached && cached.at + FALLBACK_CACHE_TTL_MS > Date.now()) {
    if (cached.value && !isSourceCoolingDown(cached.value)) return cached.value
    if (!cached.value) return null
  }

  const eligible = fallbackProviders().filter((p) => !attempted.has(sourceKey(p)))
  const known = sourcesOf(track)
  for (const source of known) {
    if (
      eligible.some((p) => p.pluginId === source.pluginId && p.providerId === source.providerId) &&
      sameRecording(track, source) &&
      !isSourceCoolingDown(source)
    ) return withSources(source, known)
  }

  const pending = eligible.filter((p) => !searched.has(sourceKey(p)))
  for (const provider of pending) searched.add(sourceKey(provider))
  const results = pending.length
    ? await Promise.allSettled(pending.map((provider) => searchProviderForFallback(provider, track)))
    : []
  let fallback: Track | null = null
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) {
      fallback = withSources(result.value, [...known, result.value])
      break
    }
  }
  fallbackCache.set(key, { value: fallback, at: Date.now() })
  return fallback
}

/** 播放失败后的恢复顺序：先换源，再按设置跳到下一首；返回 true 表示已有后续播放任务。 */
async function recoverFromFailure(
  track: Track,
  error: unknown,
  token: number,
  attempted: Set<string>,
  searched: Set<string>,
  seekTo: number,
  allowFallback: boolean
): Promise<boolean> {
  if (token !== resolveToken) return true
  clearPreloadedNext()
  notePlaybackFailure(track, playerState.resolvedQuality)
  detachAudioSource()
  playerState.loading = false
  playerState.playing = false
  if (allowFallback && settingsState.autoSourceFallback) {
    playerState.loading = true
    let fallback: Track | null = null
    try {
      fallback = await findFallbackTrack(track, attempted, searched)
    } catch { /* 换源探测失败不应挡住自动跳歌 */ }
    if (token !== resolveToken) return true
    if (fallback) {
      const index = playerState.queue.findIndex(
        (item) => item.id === track.id && item.providerId === track.providerId
      )
      if (index >= 0) playerState.queue[index] = fallback
      logEvent(
        'warn',
        'PLAYER',
        `「${track.title}」播放失败，已切换到 ${sourceLabel(fallback)}`,
        `原来源：${sourceLabel(track)} → ${sourceLabel(fallback)}`
      )
      notify(`「${track.title}」播放失败，已切换到 ${sourceLabel(fallback)}`)
      persist()
      try {
        await startPlayback(fallback, seekTo, true, undefined, attempted, searched)
      } catch { /* 新来源的失败由它自己的恢复流程处理 */ }
      return true
    }
    playerState.loading = false
  }
  if (await advanceAfterFailure(track, token)) return true
  playerState.error = error instanceof Error ? error.message : String(error || '播放失败')
  logEvent(
    'error',
    'PLAYER',
    `播放失败：${track.title} / ${track.artist}`,
    `音源：${track.providerName}\n${error instanceof Error ? error.stack || error.message : String(error)}`
  )
  return false
}

/** 没有可切换音源时接着播放下一首；整队列都失败过就停在最后一首并报错。 */
async function advanceAfterFailure(track: Track, token: number): Promise<boolean> {
  if (!settingsState.autoNextOnFailure || token !== resolveToken) return false
  const total = playerState.queue.length
  if (total < 2 || failureSkipCount >= total - 1) return false
  const index = nextIndex(1)
  if (index < 0 || index === playerState.index) return false
  failureSkipCount += 1
  playerState.index = index
  playerState.error = ''
  persist()
  logEvent(
    'warn',
    'PLAYER',
    `「${track.title}」播放失败且无可切换音源，自动播放下一首`,
    `下一首：${playerState.queue[index].title}`
  )
  notify(`「${track.title}」播放失败，已自动播放下一首`)
  try {
    await startPlayback(playerState.queue[index], 0, true)
  } catch { /* 下一首的失败由它自己的恢复流程处理 */ }
  return true
}

async function preloadBudgetAllows(): Promise<boolean> {
  if (settingsState.dataSaver || !navigator.onLine) return false
  const nav = navigator as Navigator & {
    connection?: { type?: string; effectiveType?: string; saveData?: boolean }
    getBattery?: () => Promise<{ charging?: boolean }>
  }
  if (nav.connection?.saveData) return false
  const type = String(nav.connection?.type || '').toLowerCase()
  const effectiveType = String(nav.connection?.effectiveType || '').toLowerCase()
  if (type && type !== 'wifi' && type !== 'ethernet') {
    let charging = false
    try {
      const battery = await nav.getBattery?.()
      charging = Boolean(battery?.charging)
    } catch {}
    if (!charging) return false
  }
  if (/2g/.test(effectiveType)) return false
  return true
}

function maybePreloadNext(): void {
  if (!settingsState.preloadNextTrack || playerState.mode === 'repeat-one' || !playerState.playing) return
  if (!(playerState.duration > 0) || playerState.currentTime < playerState.duration * 0.5) return
  const index = nextIndex(1)
  if (index < 0 || index === playerState.index) return
  const track = playerState.queue[index]
  if (!track) return
  const key = trackKey(track)
  if (preloadAttemptedKey === key) return
  preloadAttemptedKey = key
  void scheduleNextPreload(key, resolveToken)
}

async function scheduleNextPreload(key: string, token: number): Promise<void> {
  clearPreloadedNext()
  if (!(await preloadBudgetAllows())) return
  const index = nextIndex(1)
  if (index < 0 || index === playerState.index) return
  const track = playerState.queue[index]
  if (!track || trackKey(track) !== key) return
  const quality = preferredQualityFor(track) || playerState.quality || ''
  const controller = new AbortController()
  preloadController = controller
  const timer = setTimeout(() => controller.abort(), RESOLVE_TIMEOUT_MS)
  try {
    // URL-only: no blob download and no native stream is opened until playback starts.
    const source = await resolvePlaybackUrls(track, quality, controller.signal, true)
    if (token !== resolveToken || controller.signal.aborted) {
      source.release?.()
      return
    }
    preloadedNext = {
      ...source,
      key,
      quality: source.quality || quality,
      expiresAt: Date.now() + PRELOAD_TTL_MS
    }
  } catch {
    // Preloading is best-effort; a failed probe must not affect the current track.
  } finally {
    clearTimeout(timer)
    if (preloadController === controller) preloadController = null
  }
}

async function startPlayback(
  track: Track,
  seekTo = 0,
  allowFallback = true,
  remainingQualities?: Array<string | undefined>,
  attempted = new Set<string>(),
  searched = new Set<string>(),
  preloaded?: PreloadedSource | null
): Promise<void> {
  if (!audio) initPlayer()
  await ensureNativePlayer()
  if (releaseAttachedSource) detachAudioSource()
  intentionalPause = false
  autoResumeAttempts = 0
  attempted.add(sourceKey(track))
  playbackController?.abort()
  preloadAttemptedKey = ''
  const token = ++resolveToken
  startPending = true
  pendingStartSeek = seekTo
  reloadRequired = false
  playerState.loading = true
  playerState.error = ''
  playerState.resolvedQuality = ''
  playerState.currentTime = seekTo
  awaitingLoad = true
  clearLoadTimer()
  playerState.duration = track.durationMs ? track.durationMs / 1000 : 0
  playerState.lyrics = []
  playerState.lyricSource = ''
  playerState.activeLyric = -1
  syncBackgroundLyrics(track, [])
  attachMediaSession(track)
  const startedAt = performance.now()
  logEvent(
    'info',
    'PLAYER',
    `开始播放：${track.title}${track.artist ? ' · ' + track.artist : ''}`,
    `provider=${track.providerId}；plugin=${track.pluginId ?? ''}；ref.kind=${String(
      (track.ref as any)?.kind ?? ''
    )}；ref.id=${String((track.ref as any)?.id ?? '')}；seek=${seekTo}；duration=${Math.round(
      (track.durationMs ?? 0) / 1000
    )}s`
  )
  void loadLyrics(track)
  try {
    const localOnly = Boolean(localUrlFor(track)) || track.pluginId === 'local' || isWebDavTrack(track)
    let qualities: Array<string | undefined> = localOnly
      ? [undefined]
      : remainingQualities || trackQualityCandidates(track, playerState.quality)
    if (!localOnly && !remainingQualities) {
      const seen = new Set<string>()
      const preferred = settingsState.dataSaver ? '' : preferredQualityFor(track)
      qualities = [preferred, ...qualities]
        .filter((q): q is string => Boolean(q) && !isQualityCoolingDown(track, q || ''))
        .filter((q) => {
          const key = q || '__default__'
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
      if (!qualities.length) throw new Error('该曲目近期播放失败，暂时跳过')
    }

    for (let index = 0; index < qualities.length; index++) {
      const quality = qualities[index]
      if (token !== resolveToken) return
      playerState.resolvedQuality = quality || ''
      const preloadedForThis = index === 0
        ? preloaded || consumePreloaded(track, quality || '')
        : null
      const resolveController = new AbortController()
      playbackController = resolveController
      const resolveTimer = setTimeout(
        () => resolveController.abort(new Error('播放地址解析超时')),
        isWebDavTrack(track) ? WEBDAV_TIMEOUT_MS : RESOLVE_TIMEOUT_MS
      )
      let source: ResolvedSource
      const resolveStartedAt = performance.now()
      try {
        source = preloadedForThis || await resolvePlaybackUrls(track, quality, resolveController.signal)
        if (source.raw) source = await finalizeResolvedSource(track, source, quality, resolveController.signal)
        playerState.resolvedQuality = source.quality || quality || ''
      } finally {
        clearTimeout(resolveTimer)
      }
      if (token !== resolveToken) {
        source!.release?.()
        return
      }
      resolveController.signal.throwIfAborted()

      const playController = new AbortController()
      playbackController = playController
      let onMetadata: (() => void) | undefined
      let rejectPlay: (reason: unknown) => void = () => {}
      const aborted = new Promise<never>((_resolve, reject) => { rejectPlay = reject })
      const onAbort = () => rejectPlay(playController.signal.reason || new Error('播放已取消'))
      playController.signal.addEventListener('abort', onAbort, { once: true })
      const playTimeout = isWebDavTrack(track)
        ? WEBDAV_TIMEOUT_MS
        : index === qualities.length - 1 ? LAST_QUALITY_TIMEOUT_MS : PLAY_READY_TIMEOUT_MS
      const playTimer = setTimeout(
        () => playController.abort(new Error(`${qualityLabel(quality)}音质起播超时`)),
        playTimeout
      )
      const playStartedAt = performance.now()
      try {
        await Promise.race([aborted, (async () => {
          releasePlaybackSource()
          releaseAttachedSource = source.release
          let nativeStarted = false
          if (nativePlayerActive) {
            try {
              const result = await loadNativePlayer({
                id: trackKey(track),
                url: source.url,
                fallbackUrl: source.fallbackUrl || undefined,
                positionMs: Math.round(seekTo * 1000),
                volume: playerState.volume,
                playbackRate: Math.max(0.5, Math.min(2, Number(settingsState.playbackRate) || 1)),
                playing: true
              })
              if (Number.isFinite(result?.durationMs) && result.durationMs! > 0) {
                playerState.duration = result.durationMs! / 1000
              }
              awaitingLoad = false
              nativeStarted = true
              markNativePlaybackActive(trackKey(track))
            } catch (error) {
              nativePlayerActive = false
              clearNativePlaybackActive()
              void stopNativePlayer().catch(() => undefined)
              logEvent(
                'warn',
                'PLAYER',
                '原生播放器加载失败，本次会话改用 WebView 播放',
                error instanceof Error ? error.message : String(error)
              )
            }
          }
          if (!nativeStarted) {
            audio!.src = source.url
            applyPlaybackRate()
            onMetadata = () => {
              if (token !== resolveToken || playController.signal.aborted) return
              awaitingLoad = false
              if (seekTo > 0) { try { audio!.currentTime = seekTo } catch {} }
              resetClock()
            }
            audio!.addEventListener('loadedmetadata', onMetadata, { once: true })
            try { await audio!.play() }
            catch (error) {
              playController.signal.throwIfAborted()
              if (!source.fallbackUrl || token !== resolveToken) throw error
              logEvent('warn', 'PLAYER', '本机播放缓存不可用，改用原始音频地址', String(error))
              audio!.src = source.fallbackUrl
              applyPlaybackRate()
              await audio!.play()
            }
          }
          playController.signal.throwIfAborted()
        })()])
        if (token !== resolveToken) return
        if (index > 0) notify(`自动音质已回落至${qualityLabel(playerState.resolvedQuality)}`)
        logEvent(
          'info',
          'PLAYER',
          '播放阶段耗时',
          `quality=${qualityLabel(playerState.resolvedQuality)}；resolve=${Math.round(performance.now() - resolveStartedAt)}ms；playReady=${Math.round(performance.now() - playStartedAt)}ms；engine=${nativePlayerActive ? 'native' : 'webview'}`
        )
        break
      } catch (error) {
        if (onMetadata) audio?.removeEventListener('loadedmetadata', onMetadata)
        onMetadata = undefined
        if (token !== resolveToken) return
        playController.abort()
        detachAudioSource()
        if (index === qualities.length - 1) throw error
        awaitingLoad = true
        playerState.playing = false
        playerState.loading = true
        logEvent('warn', 'PLAYER', `${qualityLabel(quality)}不可用，尝试较低音质`, String(error))
      } finally {
        clearTimeout(playTimer)
        playController.signal.removeEventListener('abort', onAbort)
        if (playbackController === playController) playbackController = null
      }
    }

    if (token !== resolveToken) return
    clearLoadTimer()
    startPending = false
    failureSkipCount = 0
    playerState.playing = true
    playerState.loading = false
    playerState.error = ''
    awaitingLoad = false
    const positionMs = Math.round(playerState.currentTime * 1000)
    const durationMs = Math.round(playerState.duration * 1000)
    startBackgroundAudio(track, true, positionMs, durationMs)
    notePlaybackSuccess(track, playerState.resolvedQuality)
    logEvent(
      'info',
      'PLAYER',
      '起播完成',
      `total=${Math.round(performance.now() - startedAt)}ms；engine=${nativePlayerActive ? 'native' : 'webview'}；source=${sourceLabel(track)}`
    )
    addHistory(track)
    persist()
  } catch (error: any) {
    if (token !== resolveToken) return
    clearLoadTimer()
    startPending = false
    if (await recoverFromFailure(track, error, token, attempted, searched, seekTo, allowFallback)) {
      return
    }
    throw error
  }
}

export async function playTracks(tracks: Track[], index = 0): Promise<void> {
  failureSkipCount = 0
  clearPreloadedNext()
  playerState.queue = [...tracks]
  playerState.index = Math.max(0, Math.min(index, tracks.length - 1))
  playerState.currentTime = 0
  persist()
  if (playerState.queue.length) await startPlayback(playerState.queue[playerState.index])
}

export async function playTrack(track: Track, queue?: Track[]): Promise<void> {
  failureSkipCount = 0
  clearPreloadedNext()
  if (queue) {
    const index = queue.findIndex(
      (item) => item.id === track.id && item.providerId === track.providerId
    )
    return playTracks(queue, index < 0 ? 0 : index)
  }
  const existing = playerState.queue.findIndex(
    (item) => item.id === track.id && item.providerId === track.providerId
  )
  if (existing >= 0) {
    playerState.index = existing
    return startPlayback(track)
  }
  playerState.queue.splice(playerState.index + 1, 0, track)
  playerState.index += 1
  persist()
  return startPlayback(track)
}

export async function togglePlay(): Promise<void> {
  const track = currentTrack()
  if (!track) return
  if (startPending) {
    cancelPendingStart()
    updatePositionState()
    return
  }
  if (reloadRequired) {
    reloadRequired = false
    await startPlayback(track, playerState.currentTime || 0)
    return
  }
  if (nativePlayerActive) {
    if (playerState.playing) {
      intentionalPause = true
      await pauseNativePlayer()
    } else {
      intentionalPause = false
      autoResumeAttempts = 0
      try {
        await playNativePlayer()
      } catch (error: any) {
        playerState.error = error?.message ?? '播放失败'
      }
    }
    updatePositionState()
    return
  }
  if (!audio || !audio.getAttribute('src')) {
    await startPlayback(track, playerState.currentTime || 0)
    return
  }
  if (audio.paused) {
    intentionalPause = false
    autoResumeAttempts = 0
    try {
      await audio.play()
    } catch (error: any) {
      playerState.error = error?.message ?? '播放失败'
      logEvent('error', 'PLAYER', '继续播放失败', error?.stack || error?.message || error)
    }
  } else {
    intentionalPause = true
    audio.pause()
  }
  updatePositionState()
}

export async function resume(): Promise<void> {
  const track = currentTrack()
  if (!track) return
  if (startPending) return
  if (reloadRequired) {
    reloadRequired = false
    await startPlayback(track, playerState.currentTime || 0)
    return
  }
  if (nativePlayerActive) {
    if (!playerState.playing) {
      intentionalPause = false
      autoResumeAttempts = 0
      try {
        await playNativePlayer()
      } catch {}
    }
    return
  }
  if (!audio || !audio.getAttribute('src')) {
    await startPlayback(track, playerState.currentTime || 0)
    return
  }
  if (audio.paused) {
    intentionalPause = false
    autoResumeAttempts = 0
    try {
      await audio.play()
    } catch {}
  }
}

export function pause(): void {
  intentionalPause = true
  cancelPendingStart()
  if (nativePlayerActive) void pauseNativePlayer().catch(() => undefined)
  audio?.pause()
}

export function seek(time: number): void {
  const duration = nativePlayerActive || !audio
    ? playerState.duration
    : Number.isFinite(audio.duration) ? audio.duration : playerState.duration
  const value = Math.max(0, Math.min(Number(time) || 0, duration || 0))
  playerState.currentTime = value
  if (nativePlayerActive) {
    void seekNativePlayer(Math.round(value * 1000)).catch(() => undefined)
  } else if (audio) {
    try {
      audio.currentTime = value
    } catch {}
  }
  resetClock()
  updateActiveLyric()
  updatePositionState()
  if (currentTrack()) seekBackgroundAudio(value * 1000, (duration || 0) * 1000)
}

function setVolume(value: number): void {
  const volume = Math.max(0, Math.min(1, Number(value) || 0))
  playerState.volume = volume
  if (nativePlayerActive) void setNativePlayerVolume(volume).catch(() => undefined)
  if (audio) audio.volume = volume
  persist()
}

export function setMode(mode: PlayMode): void {
  playerState.mode = mode
  persist()
}

let sleepTimer: ReturnType<typeof setTimeout> | null = null

/** Stops playback after the given number of minutes (0 cancels). */
export function setSleepTimer(minutes: number): void {
  if (sleepTimer) {
    clearTimeout(sleepTimer)
    sleepTimer = null
  }
  playerState.sleepAtTrackEnd = false
  playerState.sleepEndAt = 0
  if (!Number.isFinite(minutes) || minutes <= 0) return
  playerState.sleepEndAt = Date.now() + minutes * 60_000
  sleepTimer = setTimeout(() => {
    sleepTimer = null
    playerState.sleepEndAt = 0
    pause()
  }, minutes * 60_000)
}

/** Stops after the current track instead of advancing the queue. */
export function sleepAfterCurrentTrack(): void {
  if (sleepTimer) {
    clearTimeout(sleepTimer)
    sleepTimer = null
  }
  playerState.sleepEndAt = 0
  playerState.sleepAtTrackEnd = true
}

export function cancelSleepTimer(): void {
  if (sleepTimer) {
    clearTimeout(sleepTimer)
    sleepTimer = null
  }
  playerState.sleepEndAt = 0
  playerState.sleepAtTrackEnd = false
}

export function cycleMode(): void {
  const modes: PlayMode[] = ['order', 'repeat-all', 'repeat-one', 'shuffle']
  setMode(modes[(modes.indexOf(playerState.mode) + 1) % modes.length])
}

export function setQuality(quality: string): void {
  const changed = playerState.quality !== quality
  playerState.quality = quality
  updateSettings({ quality })
  persist()
  if (!changed) return
  clearPreloadedNext()
  const track = currentTrack()
  if (!track) return
  if (playerState.playing || startPending || playerState.loading) {
    void startPlayback(track, startPending ? pendingStartSeek : playerState.currentTime).catch(() => {})
  } else if (nativePlayerActive || audio?.getAttribute('src')) {
    // Keep the current position, but reload when playback resumes.
    reloadRequired = true
  }
}

function randomIndex(total: number): number {
  const values = new Uint32Array(1)
  crypto.getRandomValues(values)
  return values[0] % total
}

function nextIndex(step: number): number {
  const total = playerState.queue.length
  if (!total) return -1
  if (playerState.mode === 'shuffle' && total > 1) {
    let index = playerState.index
    while (index === playerState.index) index = randomIndex(total)
    return index
  }
  const index = playerState.index + step
  if (index < 0) return playerState.mode === 'order' ? 0 : total - 1
  if (index >= total) return playerState.mode === 'order' ? total - 1 : 0
  return index
}

export async function next(): Promise<void> {
  failureSkipCount = 0
  const index = nextIndex(1)
  if (index < 0) return
  if (index === playerState.index && playerState.mode === 'order') return
  playerState.index = index
  const track = playerState.queue[index]
  const preloaded = consumePreloaded(track, playerState.quality)
  persist()
  await startPlayback(track, 0, true, undefined, undefined, undefined, preloaded)
}

export async function previous(): Promise<void> {
  failureSkipCount = 0
  if (playerState.currentTime > 4) {
    seek(0)
    return
  }
  clearPreloadedNext()
  const index = nextIndex(-1)
  if (index < 0) return
  playerState.index = index
  persist()
  await startPlayback(playerState.queue[index])
}

async function handleEnded(): Promise<void> {
  if (playerState.sleepAtTrackEnd) {
    playerState.sleepAtTrackEnd = false
    pause()
    playerState.playing = false
    return
  }
  if (playerState.mode === 'repeat-one') {
    seek(0)
    await resume()
    return
  }
  if (playerState.mode === 'order' && playerState.index >= playerState.queue.length - 1) {
    playerState.playing = false
    const track = currentTrack()
    if (track) syncBackgroundAudio(track, false, playerState.currentTime * 1000, playerState.duration * 1000)
    return
  }
  await next()
}

export function removeFromQueue(index: number): void {
  if (index < 0 || index >= playerState.queue.length) return
  const wasCurrent = index === playerState.index
  playerState.queue.splice(index, 1)
  if (index < playerState.index) playerState.index -= 1
  if (wasCurrent) {
    if (!playerState.queue.length) {
      cancelPendingStart()
      reloadRequired = false
      playerState.index = -1
      detachAudioSource()
      playerState.loading = false
      playerState.error = ''
      playerState.playing = false
      playerState.currentTime = 0
      playerState.duration = 0
      syncBackgroundLyrics(undefined, [])
      stopBackgroundAudio()
    } else {
      playerState.index = Math.min(playerState.index, playerState.queue.length - 1)
      void startPlayback(playerState.queue[playerState.index]).catch(() => {})
    }
  }
  persist()
}

export function clearQueue(): void {
  cancelPendingStart()
  clearPreloadedNext()
  reloadRequired = false
  playerState.queue = []
  playerState.index = -1
  detachAudioSource()
  playerState.loading = false
  playerState.error = ''
  playerState.playing = false
  playerState.currentTime = 0
  playerState.duration = 0
  syncBackgroundLyrics(undefined, [])
  stopBackgroundAudio()
  persist()
}

export function addToQueue(track: Track, playNext = false): void {
  if (playNext && playerState.index >= 0) {
    playerState.queue.splice(playerState.index + 1, 0, track)
  } else {
    playerState.queue.push(track)
  }
  persist()
}

/**
 * Normalizes a plugin lyric document into a strict, sorted line timeline.
 *
 * Some plugins omit the line-level start time and only provide word-level
 * timings. Falling back to 0 for every line makes all lines overlap at the
 * beginning, which shows up as a single lyric line looping in the status bar.
 */
function normalizePluginLyrics(document: any): LyricLine[] {
  const offset = Number(document?.offsetMs) || 0
  const source = Array.isArray(document?.lines) ? document.lines : []
  const parsed: LyricLine[] = source
    .filter((line: any) => line && typeof line === 'object')
    .map((line: any): LyricLine => {
      const words = Array.isArray(line.words) ? line.words : []
      const firstWordStart = words
        .map((word: any) => Number(word?.startTimeMs))
        .find((value: number) => Number.isFinite(value))
      const rawStart = Number(line.startTimeMs)
      const lineStart = Number.isFinite(rawStart) ? Math.max(0, rawStart) : 0
      // A missing line start is common; a literal 0 on every line is also
      // common in legacy plugins that only fill word-level timings.
      const startTimeMs = Math.max(
        0,
        (lineStart > 0 || firstWordStart == null || firstWordStart <= 0
          ? lineStart
          : firstWordStart) + offset
      )
      const rawEnd = Number(line.endTimeMs)
      const translation = String(line.translation ?? line.translations?.[0]?.text ?? '').trim()
      // Some plugins only fill the word list and leave the line text empty;
      // dropping those lines makes Lyricon fall back to the first few lines.
      const wordText = words
        .map((word: any) => String(word?.text ?? ''))
        .join('')
        .trim()
      return {
        startTimeMs,
        endTimeMs:
          Number.isFinite(rawEnd) && rawEnd + offset > startTimeMs
            ? Math.max(0, rawEnd + offset)
            : undefined,
        text: String(line.text ?? '').trim() || wordText,
        translation: translation || undefined,
        words: Array.isArray(words) && words.length ? words : undefined
      }
    })
    .filter((line: LyricLine) => Boolean(line.text))
    .sort((a: LyricLine, b: LyricLine) => a.startTimeMs - b.startTimeMs)

  return parsed.map((line: LyricLine, index: number): LyricLine => {
    const next = parsed[index + 1]
    const endTimeMs =
      line.endTimeMs && line.endTimeMs > line.startTimeMs
        ? line.endTimeMs
        : next && next.startTimeMs > line.startTimeMs
          ? next.startTimeMs
          : line.startTimeMs + 5000
    return {
      startTimeMs: line.startTimeMs,
      endTimeMs,
      text: line.text,
      translation: line.translation,
      words: normalizeTimedWords(line.words, line.startTimeMs, endTimeMs, line.text)
    }
  })
}

/** 歌名比较用的宽松形态：去掉空格、标点与常见后缀。 */
function lyricTitleKey(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s*-\s*.*$/, '')
    .replace(/[\s\-_/\\()[\]{}（）【】「」《》"'’“”·.,，。!！?？:：;；&+~`|]/g, '')
}

interface PluginLyricLookup {
  lines: LyricLine[]
  /** 网络/插件异常时不落盘，避免把一次临时失败缓存成长期无歌词。 */
  cacheable: boolean
  cached?: boolean
}

const PLUGIN_LYRIC_CACHE_PREFIX = 'pluginLyrics.'
const PLUGIN_LYRIC_TTL_MS = 7 * 24 * 60 * 60 * 1000
const pluginLyricInflight = new Map<string, Promise<PluginLyricLookup>>()

function pluginLyricKey(provider: ProviderHandle, track: Track): string {
  const artifact = pluginState.plugins.find(p => p.pluginId === track.pluginId)?.artifactSha256 || 'legacy'
  return JSON.stringify([track.pluginId, provider.providerId, track.id, artifact, track.title, track.artist])
}

async function resolvePluginLyrics(provider: ProviderHandle, track: Track): Promise<PluginLyricLookup> {
  try {
    const document = await invokeProvider(provider, 'tracks.lyrics', [track.ref])
    const lines = normalizePluginLyrics(document)
    if (lines.length) return { lines, cacheable: true }
    return { lines: await lyricsBySearch(provider, track), cacheable: true }
  } catch {
    let recovered: LyricLine[] = []
    try { recovered = await lyricsBySearch(provider, track) } catch {}
    return { lines: recovered, cacheable: recovered.length > 0 }
  }
}

async function cachedPluginLyrics(provider: ProviderHandle, track: Track): Promise<PluginLyricLookup> {
  const key = pluginLyricKey(provider, track)
  const pending = pluginLyricInflight.get(key)
  if (pending) return pending
  const task = (async (): Promise<PluginLyricLookup> => {
    try {
      const cached = await idb.get<{ at: number; lines: LyricLine[] }>('kv', PLUGIN_LYRIC_CACHE_PREFIX + key)
      if (
        cached &&
        Number.isFinite(cached.at) &&
        Date.now() - cached.at < PLUGIN_LYRIC_TTL_MS &&
        Array.isArray(cached.lines)
      ) {
        return { lines: cached.lines, cacheable: true, cached: true }
      }
    } catch {}
    const result = await resolvePluginLyrics(provider, track)
    if (result.cacheable) {
      void idb.set('kv', PLUGIN_LYRIC_CACHE_PREFIX + key, { at: Date.now(), lines: result.lines })
        .catch(() => undefined)
    }
    return result
  })()
  pluginLyricInflight.set(key, task)
  try { return await task }
  finally { if (pluginLyricInflight.get(key) === task) pluginLyricInflight.delete(key) }
}

/**
 * 导入歌单里的曲目 ref 可能只是重建出来的（缺少插件内部的额外字段），
 * 直接取歌词会拿空。这里用歌名+歌手再搜一次，拿搜索结果里的完整 ref 重试。
 */
async function lyricsBySearch(provider: ProviderHandle, track: Track): Promise<LyricLine[]> {
  if (!provider.methods.includes('tracks.search') || !provider.methods.includes('tracks.lyrics')) {
    return []
  }
  const query = `${track.title} ${track.artist}`.trim()
  if (!query) return []
  const wanted = lyricTitleKey(track.title)
  let items: any[] = []
  try {
    const result = await invokeProvider(provider, 'tracks.search', [
      { query, kinds: ['track'], filters: {}, limit: 10 }
    ])
    items = Array.isArray(result?.items) ? result.items : []
  } catch {
    return []
  }
  for (const item of items.slice(0, 8)) {
    if (item?.ref?.kind !== 'track') continue
    let candidate: Track
    try {
      candidate = toTrack(item, provider)
    } catch {
      continue
    }
    // 只认歌名一致的，避免把同歌手的另一首歌的歌词贴上来。
    if (!wanted || lyricTitleKey(candidate.title) !== wanted) continue
    try {
      const document = await invokeProvider(provider, 'tracks.lyrics', [candidate.ref])
      const lines = normalizePluginLyrics(document)
      if (lines.length) return lines
    } catch {}
  }
  return []
}

async function loadLyrics(track: Track): Promise<void> {
  const provider = providerForTrack(track)
  playerState.lyricsLoading = true
  playerState.lyrics = []
  playerState.lyricSource = ''
  syncBackgroundLyrics(track, [])
  try {
    if (provider) {
      const started = Date.now()
      const lookup = await cachedPluginLyrics(provider, track)
      if (currentTrack()?.id !== track.id) return
      if (lookup.lines.length) {
        playerState.lyrics = lookup.lines
        playerState.lyricSource = 'plugin'
        const firstLine = lookup.lines[0]
        const lastLine = lookup.lines[lookup.lines.length - 1]
        logEvent(
          'info',
          'LYRIC',
          `歌词已加载：${lookup.lines.length} 行`,
          `${firstLine.startTimeMs}ms → ${lastLine.endTimeMs ?? lastLine.startTimeMs}ms；source=plugin${lookup.cached ? '(缓存)' : ''}；耗时 ${Date.now() - started}ms`
        )
        syncBackgroundLyrics(track, playerState.lyrics)
        updateActiveLyric()
        return
      }
      if (!lookup.cacheable) {
        logEvent(
          'warn',
          'LYRIC',
          '插件取词失败，改试云端歌词',
          `provider=${provider.providerId}；ref.id=${String((track.ref as any)?.id ?? '')}`
        )
      }
    } else {
      logEvent(
        'warn',
        'LYRIC',
        '这首歌没有可用的音源插件，直接走云端歌词',
        `provider=${track.providerId}；plugin=${track.pluginId ?? ''}`
      )
    }

    if (settingsState.cloudLyrics) {
      const cloud = await matchCloudLyrics(track)
      if (currentTrack()?.id !== track.id) return
      if (cloud?.lines.length) {
        playerState.lyrics = cloud.lines
        playerState.lyricSource = cloud.source
        const cloudLast = cloud.lines[cloud.lines.length - 1]
        logEvent(
          'info',
          'LYRIC',
          `歌词已加载：${cloud.lines.length} 行`,
          `${cloud.lines[0].startTimeMs}ms → ${cloudLast.endTimeMs ?? cloudLast.startTimeMs}ms；source=${cloud.source}`
        )
        syncBackgroundLyrics(track, playerState.lyrics)
        updateActiveLyric()
      } else {
        logEvent(
          'warn',
          'LYRIC',
          '这句也没找到同步歌词',
          `${track.title} / ${track.artist}；歌词共享会保持空白`
        )
      }
    } else {
      logEvent('warn', 'LYRIC', '云端歌词已关闭，且插件没有给出歌词', `${track.title} / ${track.artist}`)
    }
  } finally {
    if (currentTrack()?.id === track.id) playerState.lyricsLoading = false
  }
}

/** Manually search LrcLib / QQ Music for the current track's lyrics. */
export async function matchLyricsOnline(target: Track | undefined = currentTrack()): Promise<void> {
  if (!target) return
  playerState.lyricsLoading = true
  playerState.lyrics = []
  playerState.lyricSource = ''
  syncBackgroundLyrics(target, [])
  try {
    const cloud = await matchCloudLyrics(target, true)
    if (currentTrack()?.id !== target.id) return
    if (cloud?.lines.length) {
      playerState.lyrics = cloud.lines
      playerState.lyricSource = cloud.source
      syncBackgroundLyrics(target, playerState.lyrics)
      updateActiveLyric()
    }
  } finally {
    if (currentTrack()?.id === target.id) playerState.lyricsLoading = false
  }
}

/** Re-publishes the current lyrics after the sharing settings change. */
export function refreshBackgroundLyrics(): void {
  syncBackgroundLyrics(currentTrack(), playerState.lyrics)
}

export function updateActiveLyric(): void {
  const lines = playerState.lyrics
  if (!lines.length) {
    playerState.activeLyric = -1
    return
  }
  const time = playerState.currentTime * 1000 - (Number(settingsState.lyricOffsetMs) || 0)
  let index = -1
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startTimeMs <= time) index = i
    else break
  }
  playerState.activeLyric = index
}

const HISTORY_KEY = 'ceru.history.v1'
const historyRevision = ref(0)

function addHistory(track: Track): void {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    const list: Track[] = raw ? JSON.parse(raw) : []
    if (!Array.isArray(list)) throw new Error('播放记录格式错误')
    const filtered = list.filter(
      (item) => !(item.id === track.id && item.providerId === track.providerId)
    )
    filtered.unshift(track)
    localStorage.setItem(HISTORY_KEY, JSON.stringify(filtered.slice(0, 100)))
    historyRevision.value++
  } catch {
    notify('播放记录保存失败，原记录未修改', 'error')
  }
}

export function getHistory(): Track[] {
  // Consumers such as computed(getHistory) update after every durable write.
  void historyRevision.value
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    const list = raw ? JSON.parse(raw) : []
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/** Clear history only; favorites, playlists, audio and queue are untouched. */
export function clearHistory(): boolean {
  try {
    localStorage.removeItem(HISTORY_KEY)
    historyRevision.value++
    return true
  } catch {
    notify('清空播放记录失败，原记录已保留', 'error')
    return false
  }
}

function providerForCurrent(): ProviderHandle | undefined {
  const track = currentTrack()
  return track ? providerForTrack(track) : undefined
}

export function registerPlayerHostHooks(): void {
  registerHostHooks({
    player: {
      getState: () => ({
        playing: playerState.playing,
        positionMs: Math.round(playerState.currentTime * 1000),
        volume: playerState.volume,
        mode: playerState.mode,
        track: currentTrack()
          ? {
              providerId: currentTrack()!.providerId,
              id: currentTrack()!.id,
              kind: 'track'
            }
          : null
      }),
      play: () => void resume(),
      pause: () => pause(),
      next: () => void next(),
      previous: () => void previous(),
      seek: (args: any[]) => seek(Number(args?.[0]) || 0),
      setVolume: (args: any[]) => setVolume(Number(args?.[0]) || 0),
      setMode: (args: any[]) => {
        const mode = String(args?.[0] ?? '')
        if (['order', 'repeat-all', 'repeat-one', 'shuffle'].includes(mode)) setMode(mode as PlayMode)
      }
    },
    queue: {
      get: () => ({
        items: playerState.queue.map((track) => ({
          ref: track.ref,
          title: track.title,
          subtitle: track.artist,
          capabilities: ['play'],
          metadata: {
            artists: [track.artist],
            album: track.album ? { title: track.album } : undefined,
            durationMs: track.durationMs,
            artworkUrl: track.artwork,
            qualities: track.qualities
          }
        })),
        currentIndex: playerState.index,
        revision: 'mobile'
      }),
      append: (args: any[]) => {
        const provider = providerForCurrent() ?? allProviders()[0]
        if (!provider) return
        for (const item of args?.[0] ?? []) {
          if (item?.ref?.kind === 'track' && item.metadata?.artists) {
            playerState.queue.push(toTrack(item, provider))
          }
        }
        persist()
      },
      replace: (args: any[]) => {
        const provider = providerForCurrent() ?? allProviders()[0]
        if (!provider) return
        playerState.queue = (args?.[0] ?? [])
          .filter((item: any) => item?.ref?.kind === 'track' && item.metadata?.artists)
          .map((item: any) => toTrack(item, provider))
        playerState.index = 0
        persist()
      },
      remove: () => undefined,
      reorder: () => undefined
    },
    history: () => getHistory()
  })
}
