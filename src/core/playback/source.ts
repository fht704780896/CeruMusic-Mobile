import { Capacitor } from '@capacitor/core'
import { allProviders, invokeProvider, type ProviderHandle } from '../plugin/manager'
import { playbackQualityCandidates } from '../quality'
import { settingsState } from '../settings'
import { localAudioUrl, openAudioStream } from '../cache/audioCache'
import type { Track } from '../track'
import { isWebDavTrack, resolveWebDavTrackSource } from '../sync/webdavMedia'

export function providerForTrack(track: Track): ProviderHandle | undefined {
  const all = allProviders(true)
  const exact = all.find(p => p.providerId === track.providerId && p.pluginId === track.pluginId)
  return exact || (!track.pluginId ? allProviders().find(p => p.providerId === track.providerId) : undefined)
}

export interface TrackSource {
  url: string
  headers?: Record<string, string>
  quality?: string
  release?: () => void
}

/**
 * Build an ordered candidate list from both provider and track metadata.
 *
 * Old code threw when the two lists had no intersection, which made otherwise
 * playable tracks fail before a single resolve request. The plugin is the final
 * authority: let it reject an unsupported tier quickly instead.
 */
export function trackQualityCandidates(track: Track, requested = ''): Array<string | undefined> {
  const provider = providerForTrack(track)
  if (!provider) throw new Error('音源插件未启用')
  const order = provider.qualities.length ? provider.qualities : track.qualities
  const available = [...new Set([...provider.qualities, ...track.qualities])]
  const primary = playbackQualityCandidates(order, available, settingsState.dataSaver ? '' : requested)
  const full = playbackQualityCandidates(order, available, '')
  const result: Array<string | undefined> = []
  const seen = new Set<string>()
  for (const quality of [...primary, ...full, ...order, ...track.qualities]) {
    const key = quality || '__default__'
    if (seen.has(key)) continue
    seen.add(key)
    result.push(quality)
  }
  return result.length ? result : [undefined]
}
/** Auto URL acquisition falls back too, so download and playback do not have conflicting rules. */
export async function resolveTrackSource(track: Track, requestedQuality = '', signal?: AbortSignal): Promise<TrackSource> {
  signal?.throwIfAborted()
  if (isWebDavTrack(track)) return resolveWebDavTrackSource(track)
  if (track.pluginId === 'local') {
    if (track.localPath) return { url: Capacitor.convertFileSrc(track.localPath), quality:'local' }
    const url = await localAudioUrl(track.id)
    if (!url) throw new Error('本机音乐服务没有启动')
    return { url, quality:'local' }
  }
  const provider = providerForTrack(track)
  if (!provider) throw new Error('音源插件未启用')
  let failure: unknown
  for (const quality of trackQualityCandidates(track, requestedQuality)) {
    signal?.throwIfAborted()
    try {
      const result = await invokeProvider(provider, 'tracks.resolve', [hydratedRef(track), quality], signal)
      signal?.throwIfAborted()
      if (!result?.ok || typeof result.url !== 'string' || !result.url) throw new Error(result?.error?.message || '无法获取播放地址')
      return { url: result.url, headers: result.requestHeaders, quality }
    } catch (error) { signal?.throwIfAborted(); failure = error }
  }
  throw failure || new Error('没有可用的音质')
}

/**
 * Portable/imported tracks may not retain private plugin payloads. Give the
 * plugin adapter enough display metadata to rebuild the provider item instead
 * of receiving an empty object and failing with an upstream 500.
 */
function hydratedRef(track: Track): any {
  const data = (track.ref as any)?.data
  if (data?.musicfree && typeof data.musicfree === 'object') return track.ref
  return {
    ...track.ref,
    data: {
      ...(data && typeof data === 'object' ? data : {}),
      hydration: {
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
        artwork: track.artwork
      }
    }
  }
}
/** URL-only resolution used by next-track preloading; no blob or stream is opened. */
export async function preloadTrackSource(track: Track, requestedQuality = '', signal?: AbortSignal): Promise<TrackSource> {
  return resolveTrackSource(track, requestedQuality, signal)
}

/** Turn a resolved source into something an <audio> / ExoPlayer instance can consume. */
export async function prepareTrackSource(source: TrackSource, signal?: AbortSignal): Promise<TrackSource> {
  signal?.throwIfAborted()
  if (!source.headers || !Object.keys(source.headers).length) return source
  if (Capacitor.isNativePlatform()) {
    return { ...source, ...await openAudioStream(source.url, source.headers, signal, settingsState.playbackCache) }
  }
  // The browser runner cannot stream a custom-header request into an <audio> element.
  const response = await fetch(source.url, { headers: source.headers, signal })
  if (!response.ok) throw new Error('音频下载失败: HTTP ' + response.status)
  const blob = await response.blob()
  signal?.throwIfAborted()
  const url = URL.createObjectURL(blob)
  return { ...source, url, release: () => URL.revokeObjectURL(url) }
}

export async function playableSource(track: Track, requestedQuality = '', signal?: AbortSignal): Promise<TrackSource> {
  const source = await resolveTrackSource(track, requestedQuality, signal)
  return prepareTrackSource(source, signal)
}
