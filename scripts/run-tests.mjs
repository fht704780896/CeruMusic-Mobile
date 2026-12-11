import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { startDevServer } from './harness/browser.mjs'

/** Curated suites: add new regression scripts here so they actually run in CI. */
const SUITES = {
  smoke: [
    'test-list-window.mjs',
    'test-player-morph.mjs',
    'test-playback-resilience.mjs',
    'test-queue-batch.mjs'
  ],
  ui: [
    'test-search-entry-motion.mjs',
    'test-player-morph.mjs',
    'test-lyric-clock.mjs',
    'test-plugin-import.mjs',
    'test-tab-motion.mjs',
    'test-queue-batch.mjs'
  ]
}
SUITES.all = [...new Set([...SUITES.smoke, ...SUITES.ui])]

const suite = process.argv[2] || 'smoke'
const requested = process.argv.slice(3)
const names = requested.length ? requested : SUITES[suite]
if (!names?.length) {
  console.error(`未知测试组：${suite}（可选：${Object.keys(SUITES).join(', ')}）`)
  process.exit(2)
}
const missing = names.filter((name) => !existsSync(new URL(`./${name}`, import.meta.url)))
if (missing.length) {
  console.error(`测试脚本不存在：${missing.join(', ')}`)
  process.exit(2)
}

const server = await startDevServer(5180)
let failed = 0
try {
  for (const name of names) {
    const ok = await runOne(name, server.url)
    if (!ok) failed += 1
  }
} finally {
  await server.stop()
}
console.log(`测试结果：${names.length - failed}/${names.length} 通过`)
if (failed) process.exitCode = 1

function runOne(name, url) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL(`./${name}`, import.meta.url))], {
      cwd: process.cwd(),
      env: { ...process.env, CERU_TEST_URL: url, CERU_URL: url },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += String(chunk) })
    child.stderr.on('data', (chunk) => { output += String(chunk) })
    child.on('close', (code) => {
      const lines = output.trim().split('\n')
      console.log(`${code === 0 ? 'PASS' : 'FAIL'} ${name}`)
      if (code !== 0) console.log(lines.slice(-12).map((line) => `  ${line}`).join('\n'))
      resolve(code === 0)
    })
  })
}
