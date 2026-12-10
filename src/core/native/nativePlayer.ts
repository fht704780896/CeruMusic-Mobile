import { Capacitor, registerPlugin } from '@capacitor/core'

export interface NativePlayerState {
  id: string
  playing: boolean
  loading: boolean
  positionMs: number
  durationMs: number
}

export interface NativePlayerProgress {
  id: string
  positionMs: number
  durationMs: number
}

interface NativePlayerPluginType {
  isAvailable(): Promise<{ available: boolean }>
  loadSource(options: {
    id: string
    url: string
    fallbackUrl?: string
    positionMs: number
    volume: number
    playbackRate: number
    playing?: boolean
  }): Promise<{ durationMs?: number }>
  play(): Promise<void>
  pause(): Promise<void>
  seek(options: { positionMs: number }): Promise<void>
  setVolume(options: { volume: number }): Promise<void>
  setPlaybackRate(options: { rate: number }): Promise<void>
  stop(): Promise<void>
  getState(): Promise<NativePlayerState>
  addListener(event: 'stateChanged', listener: (state: NativePlayerState) => void): Promise<{ remove: () => Promise<void> }>
  addListener(event: 'progress', listener: (progress: NativePlayerProgress) => void): Promise<{ remove: () => Promise<void> }>
  addListener(event: 'error', listener: (error: { id: string; message: string }) => void): Promise<{ remove: () => Promise<void> }>
  addListener(event: 'ended', listener: (payload: { id: string }) => void): Promise<{ remove: () => Promise<void> }>
}

const NativePlayer = registerPlugin<NativePlayerPluginType>('NativePlayer')
let availability: Promise<boolean> | null = null

export function nativePlayerAvailable(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return Promise.resolve(false)
  if (!availability) {
    availability = NativePlayer.isAvailable()
      .then((result) => Boolean(result?.available))
      .catch(() => false)
  }
  return availability
}

export function loadNativePlayer(options: Parameters<NativePlayerPluginType['loadSource']>[0]): Promise<{ durationMs?: number }> {
  return NativePlayer.loadSource(options)
}

export function playNativePlayer(): Promise<void> {
  return NativePlayer.play()
}

export function pauseNativePlayer(): Promise<void> {
  return NativePlayer.pause()
}

export function seekNativePlayer(positionMs: number): Promise<void> {
  return NativePlayer.seek({ positionMs })
}

export function setNativePlayerVolume(volume: number): Promise<void> {
  return NativePlayer.setVolume({ volume })
}

export function setNativePlayerRate(rate: number): Promise<void> {
  return NativePlayer.setPlaybackRate({ rate })
}

export function stopNativePlayer(): Promise<void> {
  return NativePlayer.stop()
}

export function getNativePlayerState(): Promise<NativePlayerState> {
  return NativePlayer.getState()
}

export function onNativePlayerState(listener: (state: NativePlayerState) => void): Promise<() => void> {
  return NativePlayer.addListener('stateChanged', listener).then((handle) => () => void handle.remove().catch(() => undefined))
}

export function onNativePlayerProgress(listener: (progress: NativePlayerProgress) => void): Promise<() => void> {
  return NativePlayer.addListener('progress', listener).then((handle) => () => void handle.remove().catch(() => undefined))
}

export function onNativePlayerError(listener: (error: { id: string; message: string }) => void): Promise<() => void> {
  return NativePlayer.addListener('error', listener).then((handle) => () => void handle.remove().catch(() => undefined))
}

export function onNativePlayerEnded(listener: (payload: { id: string }) => void): Promise<() => void> {
  return NativePlayer.addListener('ended', listener).then((handle) => () => void handle.remove().catch(() => undefined))
}
