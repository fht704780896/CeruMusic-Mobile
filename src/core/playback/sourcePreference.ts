import type { Track } from '../track'
import { sourceKey } from '../trackGrouping'

const PREFERRED_KEY = 'ceru.playback.preferred.v1'
const COOLDOWN_KEY = 'ceru.playback.cooldown.v1'
const PREFERRED_TTL_MS = 7 * 24 * 60 * 60 * 1000
const FAILURE_COOLDOWN_MS = 15 * 60 * 1000

interface PreferredEntry {
  key: string
  source: string
  quality: string
  updatedAt: number
}

interface CooldownEntry {
  until: number
  count: number
}

let preferred: Record<string, PreferredEntry> | null = null
let cooldowns: Record<string, CooldownEntry> | null = null

function normalize(value: string): string {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** Stable across alternative sources of the same recording. */
export function recordingKey(track: Track): string {
  const title = normalize(track.title)
  const artist = normalize(track.artist)
  if (!title || !artist) return `id:${track.pluginId || ''}:${track.providerId || ''}:${track.id || ''}`
  const duration = track.durationMs > 0 ? Math.round(track.durationMs / 1000) : 0
  return `rec:${title}:${artist}:${duration}`
}

function read(): void {
  if (preferred && cooldowns) return
  try {
    preferred = JSON.parse(localStorage.getItem(PREFERRED_KEY) || '{}') || {}
  } catch {
    preferred = {}
  }
  try {
    cooldowns = JSON.parse(localStorage.getItem(COOLDOWN_KEY) || '{}') || {}
  } catch {
    cooldowns = {}
  }
}

function writePreferred(): void {
  try {
    localStorage.setItem(PREFERRED_KEY, JSON.stringify(preferred || {}))
  } catch {}
}

function writeCooldowns(): void {
  try {
    localStorage.setItem(COOLDOWN_KEY, JSON.stringify(cooldowns || {}))
  } catch {}
}

function qualityKey(track: Track, quality: string): string {
  return `${recordingKey(track)}|${quality || 'auto'}`
}

function failureKey(track: Track, quality: string): string {
  return `${qualityKey(track, quality)}|${sourceKey(track)}`
}

function sourceCoolKey(track: Track): string {
  return `${recordingKey(track)}|source|${sourceKey(track)}`
}

export function notePlaybackSuccess(track: Track, quality: string): void {
  read()
  const key = recordingKey(track)
  preferred![key] = {
    key,
    source: sourceKey(track),
    quality: quality || '',
    updatedAt: Date.now()
  }
  const cdKey = qualityKey(track, quality)
  delete cooldowns![cdKey]
  delete cooldowns![failureKey(track, quality)]
  delete cooldowns![sourceCoolKey(track)]
  writePreferred()
  writeCooldowns()
}

export function notePlaybackFailure(track: Track, quality = ''): void {
  read()
  const now = Date.now()
  for (const key of [qualityKey(track, quality), failureKey(track, quality), sourceCoolKey(track)]) {
    const previous = cooldowns![key]
    cooldowns![key] = {
      until: now + FAILURE_COOLDOWN_MS,
      count: Math.min((previous?.count || 0) + 1, 9)
    }
  }
  writeCooldowns()
}

export function isQualityCoolingDown(track: Track, quality: string): boolean {
  read()
  const entry = cooldowns![qualityKey(track, quality)]
  return Boolean(entry && entry.until > Date.now())
}

export function isSourceCoolingDown(track: Track): boolean {
  read()
  const entry = cooldowns![sourceCoolKey(track)]
  return Boolean(entry && entry.until > Date.now())
}

export function preferredQualityFor(track: Track): string {
  read()
  const entry = preferred![recordingKey(track)]
  if (!entry || entry.updatedAt + PREFERRED_TTL_MS < Date.now()) return ''
  return entry.quality || ''
}

export function cleanupPlaybackPreferences(): void {
  read()
  const now = Date.now()
  let changed = false
  for (const [key, entry] of Object.entries(preferred!)) {
    if (entry.updatedAt + PREFERRED_TTL_MS < now) {
      delete preferred![key]
      changed = true
    }
  }
  for (const [key, entry] of Object.entries(cooldowns!)) {
    if (entry.until < now) {
      delete cooldowns![key]
      changed = true
    }
  }
  if (changed) {
    writePreferred()
    writeCooldowns()
  }
}
