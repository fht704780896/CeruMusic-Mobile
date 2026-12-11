import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

const base = process.env.CERU_TEST_URL || 'http://127.0.0.1:5180'
const executablePath =
  process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--mute-audio']
})
const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
await context.route('**/*', (route) => {
  const hostname = new URL(route.request().url()).hostname
  return ['127.0.0.1', 'localhost'].includes(hostname)
    ? route.continue()
    : route.abort('blockedbyclient')
})
await context.addInitScript(() => {
  try {
    localStorage.setItem('ceru.update.v1', JSON.stringify({ autoCheck: false }))
  } catch {}
})

const page = await context.newPage()
const errors = []
page.on('pageerror', (error) => errors.push(error.message))
page.on('console', (message) => {
  if (message.type() === 'error' && !message.text().includes('ERR_BLOCKED_BY_CLIENT')) {
    errors.push(message.text())
  }
})

try {
  await page.goto(base, { waitUntil: 'networkidle' })
  await page.waitForFunction(() => window.__ceruDebug && !window.__ceruDebug.pluginState.loading)

  const result = await page.evaluate(async () => {
    const mod = await import('/src/core/playback/sourcePreference.ts')
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const primary = {
      id: `pref-${suffix}`,
      pluginId: 'fixture-a',
      providerId: 'tone',
      providerName: 'Tone A',
      ref: { kind: 'track', id: `pref-${suffix}` },
      title: `Playback Preference ${suffix}`,
      artist: 'Resilience Fixture',
      album: '',
      artwork: '',
      durationMs: 180000,
      qualities: ['128k', '320k']
    }
    const alternative = {
      ...primary,
      id: `alt-${suffix}`,
      pluginId: 'fixture-b',
      providerId: 'tone'
    }
    const sameKey = mod.recordingKey(primary) === mod.recordingKey(alternative)
    mod.notePlaybackSuccess(primary, '128k')
    const preferred = mod.preferredQualityFor(alternative)
    mod.notePlaybackFailure(primary, '320k')
    const nativeMod = await import('/src/core/native/nativePlayer.ts')
    nativeMod.clearNativePlaybackActive()
    nativeMod.markNativePlaybackActive(`qa-${suffix}`)
    const crashGuardDetected = nativeMod.nativePlayerCrashGuardActive()
    nativeMod.clearNativePlaybackActive()
    const qualityMod = await import('/src/core/quality.ts')
    const autoCandidates = qualityMod.playbackQualityCandidates(
      ['low', 'standard', 'high', 'lossless'],
      ['low', 'standard', 'high', 'lossless'],
      ''
    )
    const settingsMod = await import('/src/core/settings.ts')
    localStorage.setItem('ceru.settings.v1', JSON.stringify({
      version: 4,
      quality: '128k',
      allowAudioMix: false,
      useNativePlayer: true
    }))
    settingsMod.restoreSettings()
    const dataSaverDefault = settingsMod.settingsState.dataSaver === false
    const savedVersion = JSON.parse(localStorage.getItem('ceru.settings.v1') || '{}').version
    settingsMod.settingsState.dataSaver = true
    const dataSaverBlocksUnknownNetwork = settingsMod.dataSaverAllowsNetwork() === false
    settingsMod.settingsState.dataSaver = false
    return {
      dataSaverDefault,
      dataSaverVersion: savedVersion,
      dataSaverBlocksUnknownNetwork,
      qualityPersisted: settingsMod.settingsState.quality === '128k',
      mixPreferencePersisted: settingsMod.settingsState.allowAudioMix === false,
      nativePreferencePersisted: settingsMod.settingsState.useNativePlayer === true,
      autoCandidates,
      sameKey,
      preferred,
      coolingFailedQuality: mod.isQualityCoolingDown(primary, '320k'),
      successfulQualityStillUsable: !mod.isQualityCoolingDown(primary, '128k'),
      failedSourceCooling: mod.isSourceCoolingDown(primary),
      alternativeSourceUsable: !mod.isSourceCoolingDown(alternative),
      crashGuardDetected,
      crashGuardCleared: !nativeMod.nativePlayerCrashGuardActive()
    }
  })

  assert.deepEqual(result.autoCandidates, ['low', 'standard', 'high', 'lossless'], 'auto quality should start from the lowest tier')
  assert.equal(result.dataSaverDefault, true, 'v4 settings should migrate with data saver off')
  assert.equal(result.dataSaverVersion, 5, 'settings should migrate to v5')
  assert.equal(result.dataSaverBlocksUnknownNetwork, true, 'data saver should block metered/unknown networks')
  assert.equal(result.qualityPersisted, true, 'v4 settings should preserve 128k quality')
  assert.equal(result.mixPreferencePersisted, true, 'v4 settings should preserve allowAudioMix')
  assert.equal(result.nativePreferencePersisted, true, 'v4 settings should preserve useNativePlayer')
  assert.equal(result.sameKey, true, 'alternatives should share a recording preference key')
  assert.equal(result.preferred, '128k', 'successful quality should be reused')
  assert.equal(result.coolingFailedQuality, true, 'failed quality should be cooled down')
  assert.equal(result.successfulQualityStillUsable, true, 'successful quality should stay usable')
  assert.equal(result.failedSourceCooling, true, 'failed source should be cooled down')
  assert.equal(result.alternativeSourceUsable, true, 'other sources must remain eligible')
  assert.equal(result.crashGuardDetected, true, 'active native marker should trigger crash guard')
  assert.equal(result.crashGuardCleared, true, 'clearing the marker should release crash guard')
  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`)
} finally {
  await browser.close()
}

console.log('播放偏好与失败冷却测试通过')
