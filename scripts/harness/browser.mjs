import { spawn } from 'node:child_process'
import { chromium } from 'playwright-core'

export const BASE_URL = process.env.CERU_TEST_URL || 'http://127.0.0.1:5180'

export function chromePath() {
  return (
    process.env.CHROME_PATH ||
    process.env.CHROME_BIN ||
    'C:/Program Files/Google/Chrome/Application/chrome.exe'
  )
}

export function launchBrowser() {
  return chromium.launch({
    executablePath: chromePath(),
    headless: true,
    args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio']
  })
}

export function newContext(browser, options = {}) {
  return browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    ...options
  })
}

/** Starts Vite directly (no shell) so the returned stop() reliably kills it. */
export async function startDevServer(port = 5180) {
  const url = `http://127.0.0.1:${port}`
  const child = spawn(
    process.execPath,
    [
      'node_modules/vite/bin/vite.js',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--strictPort'
    ],
    { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let output = ''
  child.stdout.on('data', (chunk) => { output += String(chunk) })
  child.stderr.on('data', (chunk) => { output += String(chunk) })

  const deadline = Date.now() + 40_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Vite 启动失败：\n${output}`)
    try {
      if ((await fetch(url)).ok) return { url, stop: () => stopChild(child) }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  await stopChild(child)
  throw new Error(`Vite 启动超时：\n${output}`)
}

async function stopChild(child) {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise((resolve) => {
    child.once('exit', resolve)
    setTimeout(resolve, 3000)
  })
  if (child.exitCode === null) child.kill('SIGKILL')
}
