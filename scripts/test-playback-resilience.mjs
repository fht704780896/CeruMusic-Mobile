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
    return {
      sameKey,
      preferred,
      coolingFailedQuality: mod.isQualityCoolingDown(primary, '320k'),
      successfulQualityStillUsable: !mod.isQualityCoolingDown(primary, '128k'),
      failedSourceCooling: mod.isSourceCoolingDown(primary),
      alternativeSourceUsable: !mod.isSourceCoolingDown(alternative)
    }
  })

  assert.equal(result.sameKey, true, 'alternatives should share a recording preference key')
  assert.equal(result.preferred, '128k', 'successful quality should be reused')
  assert.equal(result.coolingFailedQuality, true, 'failed quality should be cooled down')
  assert.equal(result.successfulQualityStillUsable, true, 'successful quality should stay usable')
  assert.equal(result.failedSourceCooling, true, 'failed source should be cooled down')
  assert.equal(result.alternativeSourceUsable, true, 'other sources must remain eligible')
  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`)
} finally {
  await browser.close()
}

console.log('播放偏好与失败冷却测试通过')
