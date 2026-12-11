import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

const base = process.env.CERU_TEST_URL || 'http://127.0.0.1:5180'
const executablePath =
  process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const tracks = [1, 2, 3].map((n) => ({
  id: `queue-batch-${n}`,
  pluginId: 'test',
  providerId: 'test',
  providerName: 'Test',
  ref: { providerId: 'test', kind: 'track', id: `queue-batch-${n}` },
  title: `Queue batch ${n}`,
  artist: 'Motion',
  album: '',
  artwork: '/default-cover.png',
  durationMs: 180000,
  qualities: ['128k']
}))

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--mute-audio']
})
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  hasTouch: true
})
await context.route('**/*', (route) => {
  const hostname = new URL(route.request().url()).hostname
  return ['127.0.0.1', 'localhost'].includes(hostname)
    ? route.continue()
    : route.abort('blockedbyclient')
})
await context.addInitScript((fixtureTracks) => {
  try {
    localStorage.setItem('ceru.update.v1', JSON.stringify({ autoCheck: false }))
    localStorage.setItem('ceru.player.v1', JSON.stringify({
      queue: fixtureTracks,
      index: 0,
      volume: 1,
      mode: 'order',
      quality: '',
      currentTime: 0
    }))
  } catch {
    // Sandboxed plugin frames do not have same-origin storage.
  }
}, tracks)

const page = await context.newPage()

try {
  await page.goto(`${base}/#/player?panel=queue`, { waitUntil: 'networkidle' })
  await page.waitForFunction(() => window.__ceruDebug && !window.__ceruDebug.pluginState.loading)
  await page.locator('.q-sheet').waitFor({ state: 'visible' })

  assert.equal(await page.locator('.q-row').count(), 3)
  assert.equal(await page.locator('.q-row .q-sel').count(), 0)
  assert.equal(await page.locator('.q-del').count(), 3)

  await page.locator('.q-sheet button[aria-label="多选"]').click()
  assert.equal(await page.locator('.q-row .q-sel').count(), 3)
  assert.equal(await page.locator('.q-del').count(), 0)

  await page.locator('.q-selhead button').click()
  assert.equal(await page.locator('.q-row.selected').count(), 3)
  assert.match(await page.locator('.q-selhead').innerText(), /已选择 3 首/)

  await page.locator('.q-row .q-sel').first().click()
  assert.equal(await page.locator('.q-row.selected').count(), 2)

  await page.locator('.q-selbar button', { hasText: '下载' }).click()
  await page.locator('.q-selbar').waitFor({ state: 'detached' })
  const downloadedIds = await page.evaluate(() =>
    window.__ceruDebug.downloads.downloadState.tasks.map((task) => task.track?.id).filter(Boolean)
  )
  assert.ok(downloadedIds.includes('queue-batch-2'), 'second selected track should be queued for download')
  assert.ok(downloadedIds.includes('queue-batch-3'), 'third selected track should be queued for download')
  assert.ok(!downloadedIds.includes('queue-batch-1'), 'deselected track must not be downloaded')

  await page.locator('.q-sheet button[aria-label="多选"]').click()
  await page.locator('.q-row .q-sel').nth(0).click()
  await page.locator('.q-row .q-sel').nth(1).click()
  assert.equal(await page.locator('.q-row.selected').count(), 2)

  await page.locator('.q-selbar button', { hasText: '加入歌单' }).click()
  const sheet = page.locator('.sheet-mask .sheet[aria-label="添加到歌单"]')
  await sheet.waitFor({ state: 'visible' })
  assert.match(await sheet.locator('.hint.truncate').first().innerText(), /已选择 2 首歌曲/)
  const playlistName = `队列批量歌单-${Date.now()}`
  await sheet.locator('input').fill(playlistName)
  await sheet.locator('button', { hasText: '创建并添加' }).click()
  await sheet.waitFor({ state: 'detached' })

  const readPlaylist = (name) => page.evaluate((playlistName) => {
    const raw = localStorage.getItem('ceru.library.v1')
    const saved = raw ? JSON.parse(raw) : { playlists: [] }
    return (saved.playlists || []).find((playlist) => playlist.name === playlistName)?.tracks.map((track) => track.id) || []
  }, name)
  const created = await readPlaylist(playlistName)
  assert.deepEqual([...created].sort(), ['queue-batch-1', 'queue-batch-2'])

  await page.locator('.q-sheet button[aria-label="多选"]').click()
  await page.locator('.q-row .q-sel').nth(0).click()
  await page.locator('.q-row .q-sel').nth(1).click()
  await page.locator('.q-selbar button', { hasText: '加入歌单' }).click()
  await sheet.waitFor({ state: 'visible' })
  await sheet.locator('.sh-item', { hasText: playlistName }).click()
  await sheet.waitFor({ state: 'detached' })
  assert.equal((await readPlaylist(playlistName)).length, 2, 'duplicate tracks must be skipped')

  console.log('PASS queue batch: 多选、全选、批量下载、批量建歌单与重复跳过')
} finally {
  await browser.close()
}
