import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Page } from 'playwright-core'

const reservation = createServer().listen(0, '127.0.0.1')
await once(reservation, 'listening')
const address = reservation.address()
assert.ok(address && typeof address === 'object')
const port = address.port
await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()))
const host = `http://127.0.0.1:${port}`
const temp = await mkdtemp(join(tmpdir(), 'frameshift-browser-'))
const fixture = join(temp, 'browser-fixture.mp4')
const root = resolve(process.env.FRAMESHIFT_APP_DIR || '.')
const launcher = process.env.FRAMESHIFT_APP_DIR ? 'start.sh' : 'backend/start.sh'
const service = spawn('sh', [join(root, launcher)], {
  cwd: root, env: { ...process.env, PORT: String(port), FRAMESHIFT_DATA_DIR: join(temp, 'vault'), UVICORN_LOG_LEVEL: 'warning' },
  stdio: ['ignore', 'ignore', 'pipe'],
})
let stderr = ''
service.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
const errors: string[] = []

async function pixels(page: Page, selector: string) {
  return page.locator(selector).evaluate(canvas => {
    if (!(canvas instanceof HTMLCanvasElement)) throw new Error('Expected canvas')
    const data = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data
    if (!data) throw new Error('Missing canvas image')
    let total = 0
    for (let i = 0; i < data.length; i += 4) total += data[i] ?? 0
    return { average: total / (data.length / 4), width: canvas.width, height: canvas.height }
  })
}

async function waitFilter(page: Page, name: RegExp, key: string) {
  const control = page.getByRole('slider', { name })
  const value = await control.inputValue()
  const target = await control.getAttribute(key === 'Home' ? 'min' : 'max')
  if (Number(value) !== Number(target)) {
    const [response] = await Promise.all([page.waitForResponse(response => response.url().endsWith('/api/filters') && response.ok()), control.press(key)])
    const receipt: unknown = await response.json()
    assert.ok(receipt && typeof receipt === 'object' && 'revision' in receipt && typeof receipt.revision === 'number')
    await page.locator(`.stage canvas[data-revision="${receipt.revision}"]`).waitFor()
  }
}

async function ready() {
  for (let trial = 0; trial < 80; trial++) {
    try {
      const response = await fetch(host + '/api/preview')
      if (response.status === 200) {
        await response.arrayBuffer()
        return
      }
    } catch {
      // Wait for cold start.
    }
    await delay(100)
  }
  throw new Error(`FrameShift did not start. ${stderr}`)
}

async function frameId(page: Page) {
  const value = await page.locator('.stage canvas').getAttribute('data-frame')
  assert.ok(value)
  return value
}

async function verifyLayout(page: Page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
  for (const selector of ['.stage', '.sliders', '.inspector']) {
    const region = await page.locator(selector).boundingBox()
    assert.ok(region && region.width > 0 && region.x >= 0)
    assert.ok(region.x + region.width <= (page.viewportSize()?.width ?? 0))
  }
}

function observe(page: Page) {
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
}

try {
  const made = spawnSync(process.env.FRAMESHIFT_FFMPEG || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=5:size=320x180:rate=25', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fixture], { encoding: 'utf8' })
  assert.equal(made.status, 0, made.stderr)
  await ready()
  await mkdir('artifacts', { recursive: true })
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome',
    headless: true,
  })
  try {
    const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    desktop.setDefaultTimeout(8000)
    observe(desktop)
    await desktop.goto(host)
    await desktop.locator('.stage canvas[data-frame]').waitFor()
    const first = await frameId(desktop)
    await desktop.waitForFunction(id => document.querySelector('.stage canvas')?.getAttribute('data-frame') !== id, first)
    await waitFilter(desktop, /Brightness/, 'Home')
    const low = await pixels(desktop, '.stage canvas')
    await waitFilter(desktop, /Brightness/, 'End')
    const high = await pixels(desktop, '.stage canvas')
    assert.ok(high.average - low.average > 20)
    for (const name of [/Denoise/, /Contrast/]) {
      await waitFilter(desktop, name, 'Home')
      await waitFilter(desktop, name, 'End')
    }
    await desktop.getByRole('button', { name: 'Reset' }).click()
    await desktop.getByRole('button', { name: 'Select detail' }).click()
    const selected = await frameId(desktop)
    await desktop.locator('.stage').press('ArrowRight')
    await desktop.getByRole('spinbutton', { name: 'Width' }).fill('140')
    await desktop.getByRole('button', { name: 'Inspect detail' }).click()
    await desktop.getByText('Single-frame enhancement').waitFor()
    assert.equal(await desktop.getByTestId('inspected-frame').textContent(), selected)
    const original = await pixels(desktop, 'figure canvas[aria-label="Original detail"]')
    const enhanced = await pixels(desktop, 'figure canvas[aria-label="Enhanced detail"]')
    assert.equal(original.width, 560)
    assert.equal(original.width, enhanced.width)
    assert.equal(original.height, enhanced.height)
    assert.notEqual(original.average, enhanced.average)
    for (const scale of [2, 3, 4]) {
      await desktop.getByRole('button', { name: `${scale}×`, exact: true }).click()
      await desktop.waitForFunction(width => document.querySelector<HTMLCanvasElement>('figure canvas[aria-label="Original detail"]')?.width === width, scale * 140)
      assert.equal(await desktop.getByTestId('inspected-frame').textContent(), selected)
    }
    await desktop.getByText('Processing time', { exact: true }).waitFor()
    await desktop.getByRole('checkbox', { name: 'Multi-frame' }).check()
    await desktop.getByText(/Multi-frame enhancement|single-frame fallback/).waitFor()
    await verifyLayout(desktop)
    await desktop.screenshot({ path: 'artifacts/desktop.png', fullPage: true })

    await Promise.all([desktop.waitForResponse(response => response.url().endsWith('/api/snapshots/save') && response.ok()),
      desktop.getByRole('button', { name: 'Save snapshot' }).click()])
    await desktop.getByRole('button', { name: 'Change source' }).click()
    const dialog = desktop.getByRole('dialog', { name: 'Connect a source' })
    await dialog.getByRole('radio', { name: 'Video file', exact: true }).check()
    await dialog.getByLabel('Video file to upload').setInputFiles(fixture)
    await desktop.screenshot({ path: 'artifacts/source-dialog.png', fullPage: true })
    await dialog.getByRole('button', { name: 'Connect source' }).click()
    await dialog.waitFor({ state: 'hidden' })
    await desktop.getByText('browser-fixture.mp4', { exact: true }).first().waitFor()
    await desktop.getByRole('spinbutton', { name: 'Seek to (seconds)' }).fill('0.8')
    await Promise.all([desktop.waitForResponse(r => r.url().endsWith('/api/sources/playback') && r.ok()), desktop.getByRole('button', { name: 'Seek', exact: true }).click()])
    await desktop.getByRole('button', { name: 'Pause playback' }).click()
    await desktop.getByRole('button', { name: 'Resume playback' }).click()
    await desktop.getByRole('button', { name: 'Original', exact: true }).click()
    await desktop.locator('.stage canvas[data-original="true"]').waitFor()
    await desktop.getByRole('button', { name: 'Start recording' }).click()
    await desktop.getByRole('button', { name: 'Stop recording' }).waitFor()
    await desktop.locator('.record-state').filter({ hasText: /^Recording$/ }).waitFor()
    await delay(5200)
    await desktop.getByRole('button', { name: 'Stop recording' }).click()
    await desktop.getByRole('button', { name: 'Start recording' }).waitFor()
    await desktop.getByRole('link', { name: 'Vault', exact: true }).click()
    await desktop.getByRole('heading', { name: 'Recordings vault' }).waitFor()
    await desktop.getByRole('button', { name: 'Snapshots' }).click()
    const [download] = await Promise.all([desktop.waitForEvent('download'), desktop.getByRole('link', { name: 'Raw crop', exact: true }).click()])
    assert.equal(download.suggestedFilename(), 'raw_crop.png')
    await desktop.screenshot({ path: 'artifacts/vault-snapshots.png', fullPage: true })
    await desktop.getByRole('button', { name: 'Recordings', exact: true }).click()
    await desktop.getByRole('button', { name: 'Play', exact: true }).first().click()
    const video = desktop.locator('video').first()
    await video.waitFor()
    const duration = await video.evaluate(async node => {
      if (!(node instanceof HTMLVideoElement)) throw new Error('Expected a video player.')
      await node.play()
      node.currentTime = Math.min(0.3, node.duration / 2)
      return node.duration
    })
    assert.ok(duration >= 4, `Expected roughly five seconds of recording, got ${duration}`)
    await desktop.screenshot({ path: 'artifacts/vault-recordings.png', fullPage: true })
    await desktop.getByRole('button', { name: 'Close', exact: true }).click()
    await desktop.getByRole('button', { name: 'Delete', exact: true }).first().click()
    await desktop.getByRole('button', { name: 'Delete recording', exact: true }).click()
    await desktop.getByRole('button', { name: 'Play', exact: true }).waitFor({ state: 'hidden' })
    await desktop.getByRole('link', { name: 'Live', exact: true }).click()
    await desktop.getByRole('button', { name: 'Change source' }).click()
    await dialog.getByRole('radio', { name: 'Synthetic demo', exact: true }).check()
    await dialog.getByRole('button', { name: 'Connect source' }).click()
    await dialog.waitFor({ state: 'hidden' })

    const narrow = await browser.newPage({ viewport: { width: 390, height: 844 } })
    narrow.setDefaultTimeout(8000)
    observe(narrow)
    await narrow.goto(host)
    await narrow.locator('.stage canvas[data-frame]').waitFor()
    const stage = await narrow.locator('.stage').boundingBox()
    assert.ok(stage)
    await narrow.mouse.move(stage.x + stage.width * 0.53, stage.y + stage.height * 0.63)
    await narrow.mouse.down()
    const pinned = await frameId(narrow)
    await narrow.mouse.move(stage.x + stage.width * 0.68, stage.y + stage.height * 0.81, { steps: 8 })
    await narrow.mouse.up()
    await narrow.getByText('Single-frame enhancement').waitFor()
    assert.equal(await narrow.getByTestId('inspected-frame').textContent(), pinned)
    await verifyLayout(narrow)
    await narrow.screenshot({ path: 'artifacts/narrow.png', fullPage: true })
    await narrow.getByRole('button', { name: 'Change source' }).click()
    const narrowDialog = narrow.getByRole('dialog', { name: 'Connect a source' })
    await narrowDialog.getByRole('radio', { name: 'Network stream' }).check()
    await narrowDialog.getByRole('textbox', { name: 'Stream URL' }).waitFor()
    await narrow.screenshot({ path: 'artifacts/narrow-source-dialog.png', fullPage: true })
    await narrow.keyboard.press('Escape')
    await narrowDialog.waitFor({ state: 'hidden' })
  } finally {
    await browser.close()
  }
  assert.deepEqual(errors, [])
  assert.equal(stderr, '')
  console.log('Browser smoke passed at 1440 × 900 and 390 × 844, with file capture, recording playback, and snapshot review.')
} finally {
  if (service.exitCode === null && service.signalCode === null) {
    const exit = once(service, 'exit')
    service.kill()
    await exit
  }
  await rm(temp, { recursive: true, force: true })
}
