import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, devices, type Page } from 'playwright-core'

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
const expectAI = Boolean(process.env.FRAMESHIFT_APP_DIR || process.env.FRAMESHIFT_TEST_ONNX)
const service = spawn('sh', [join(root, launcher)], {
  cwd: root, env: { ...process.env, PORT: String(port), FRAMESHIFT_DATA_DIR: join(temp, 'vault'), UVICORN_LOG_LEVEL: 'warning',
    ...(process.env.FRAMESHIFT_TEST_ONNX ? { FRAMESHIFT_MODEL: resolve(process.env.FRAMESHIFT_TEST_ONNX) } : {}) },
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
    for (let i = 0; i < data.length; i += 4) total += 0.2126 * (data[i] ?? 0) + 0.7152 * (data[i + 1] ?? 0) + 0.0722 * (data[i + 2] ?? 0)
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
  // The packaged launcher can install dependencies before Uvicorn starts.
  const deadline = Date.now() + (process.env.FRAMESHIFT_APP_DIR ? 120_000 : 8_000)
  while (Date.now() < deadline && service.exitCode === null && service.signalCode === null) {
    try {
      const response = await fetch(host + '/api/health', { signal: AbortSignal.timeout(1000) })
      if (response.status === 200) {
        return await response.json()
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
  for (const selector of ['.stage', '.adjustments > .sliders', '.inspector']) {
    const region = await page.locator(selector).boundingBox()
    assert.ok(region && region.width > 0 && region.x >= 0)
    assert.ok(region.x + region.width <= (page.viewportSize()?.width ?? 0))
  }
}

function observe(page: Page) {
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', response => {
    if (response.status() >= 400) errors.push(`${response.request().method()} ${new URL(response.url()).pathname}: ${response.status()}`)
  })
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
}

try {
  const made = spawnSync(process.env.FRAMESHIFT_FFMPEG || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=5:size=320x180:rate=25', '-vf', 'eq=brightness=-0.12:contrast=0.65:saturation=0.35', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fixture], { encoding: 'utf8' })
  assert.equal(made.status, 0, made.stderr)
  const health = await ready()
  assert.equal(health.kind, 'none')
  assert.equal(health.onnx_ready, expectAI, stderr)
  assert.equal(health.recordingCodec, 'h264')
  await mkdir('artifacts', { recursive: true })
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    headless: true,
  })
  try {
    const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    desktop.setDefaultTimeout(8000)
    observe(desktop)
    await desktop.goto(host)
    await desktop.getByRole('heading', { name: 'Choose a video source' }).waitFor()
    await desktop.screenshot({ path: 'artifacts/source-start.png', fullPage: true })
    const dialog = desktop.getByRole('dialog', { name: 'Choose a source' })
    await desktop.getByRole('button', { name: 'Video file' }).click()
    await dialog.getByLabel('Choose a video').setInputFiles(fixture)
    await desktop.screenshot({ path: 'artifacts/source-dialog.png', fullPage: true })
    await dialog.getByRole('button', { name: 'Open video' }).click()
    await dialog.waitFor({ state: 'hidden' })
    await desktop.locator('.stage canvas[data-frame]').waitFor()
    assert.equal(await desktop.getByRole('button', { name: '2×', exact: true }).getAttribute('aria-pressed'), 'true')
    const aiZoom = desktop.getByRole('checkbox', { name: 'AI Zoom' })
    assert.equal(await aiZoom.isChecked(), false)
    assert.equal(await aiZoom.isDisabled(), !expectAI)
    assert.equal(await desktop.getByRole('checkbox', { name: 'Multi-frame' }).isChecked(), false)
    const recordingMode = desktop.getByRole('combobox', { name: /^Recording mode/ })
    assert.equal(await recordingMode.inputValue(), 'original')
    const first = await frameId(desktop)
    await desktop.waitForFunction(id => document.querySelector('.stage canvas')?.getAttribute('data-frame') !== id, first)
    await waitFilter(desktop, /Exposure/, 'Home')
    const low = await pixels(desktop, '.stage canvas')
    await waitFilter(desktop, /Exposure/, 'End')
    const high = await pixels(desktop, '.stage canvas')
    assert.ok(high.average - low.average > 20, `Expected a visible brightness increase (${low.average} → ${high.average})`)
    for (const name of [/Denoise/, /Contrast/]) {
      await waitFilter(desktop, name, 'Home')
      await waitFilter(desktop, name, 'End')
    }
    const adjust = desktop.locator('.grade-adjust summary')
    const advanced = desktop.locator('.grade-panel')
    assert.equal(await advanced.isVisible(), false)
    await adjust.click()
    for (const [group, names] of [['Light', ['Highlights', 'Shadows', 'Whites', 'Blacks']],
      ['Color', ['Temperature', 'Tint', 'Vibrance', 'Saturation']], ['Effects', ['Texture', 'Clarity', 'Dehaze']],
      ['Detail', ['Color Denoise', 'Sharpening']]] as const) {
      await advanced.getByRole('button', { name: group, exact: true }).click()
      for (const name of names) await waitFilter(desktop, new RegExp(`^${name}$`), 'End')
    }
    await advanced.getByRole('button', { name: 'Color Mixer', exact: true }).click()
    const colorRange = advanced.getByRole('combobox', { name: 'Color range' })
    assert.equal(await colorRange.locator('option').count(), 8)
    await colorRange.selectOption('Magenta')
    const gradeNumber = advanced.getByRole('spinbutton', { name: 'Saturation value', exact: true })
    await gradeNumber.fill('73')
    const [mixerReceipt] = await Promise.all([desktop.waitForResponse(r => r.url().endsWith('/api/filters') && r.ok()), gradeNumber.press('Enter')])
    assert.equal((await mixerReceipt.json()).filters.magentaSaturation, 73)
    const [reset] = await Promise.all([desktop.waitForResponse(r => r.url().endsWith('/api/filters') && r.ok()),
      desktop.getByRole('button', { name: 'Reset to Enhanced defaults', exact: true }).click()])
    const receipt = await reset.json()
    const presets = (await fetch(`${host}/api/health`).then(r => r.json())).presets
    assert.deepEqual(receipt.filters, presets.natural)
    await desktop.locator(`.stage canvas[data-revision="${receipt.revision}"]`).waitFor()
    await desktop.screenshot({ path: 'artifacts/enhanced-controls.png', fullPage: true })
    await adjust.click()
    await desktop.getByRole('button', { name: 'Select detail' }).click()
    const selected = await frameId(desktop)
    await desktop.locator('.stage').press('ArrowRight')
    await desktop.getByRole('spinbutton', { name: 'Width' }).fill('140').catch(async error => {
      const alerts = await desktop.getByRole('alert').allTextContents()
      throw new Error(`Desktop selection did not remain pinned: ${[...alerts, ...errors].join('; ')}`, { cause: error })
    })
    const previewX = Number(await desktop.getByRole('spinbutton', { name: 'X', exact: true }).inputValue())
    const cropWidth = Math.ceil((previewX + 140) / 4) - Math.floor(previewX / 4)
    await desktop.getByRole('button', { name: 'Inspect detail' }).click()
    await desktop.getByTestId('inspected-frame').waitFor()
    assert.equal(await desktop.getByTestId('inspected-frame').textContent(), selected)
    const original = await pixels(desktop, 'figure canvas[aria-label="Original detail"]')
    const enhanced = await pixels(desktop, 'figure canvas[aria-label="Enhanced detail"]')
    assert.equal(original.width, cropWidth * 2)
    assert.equal(original.width, enhanced.width)
    assert.equal(original.height, enhanced.height)
    assert.notEqual(original.average, enhanced.average)
    for (const scale of [3, 4, 2]) {
      await desktop.getByRole('button', { name: `${scale}×`, exact: true }).click()
      await desktop.waitForFunction(width => document.querySelector<HTMLCanvasElement>('figure canvas[aria-label="Original detail"]')?.width === width, scale * cropWidth)
      assert.equal(await desktop.getByTestId('inspected-frame').textContent(), selected)
    }
    await desktop.getByText('Processing time', { exact: true }).waitFor()
    await desktop.getByRole('checkbox', { name: 'Multi-frame' }).check()
    await desktop.getByText(/Multi-frame denoising|single-frame fallback/i).waitFor()
    await waitFilter(desktop, /Exposure/, 'End')
    await desktop.getByRole('button', { name: 'Reapply to this frame' }).click()
    await desktop.getByRole('button', { name: 'Reapply to this frame' }).waitFor({ state: 'hidden' })
    assert.equal(await desktop.getByTestId('inspected-frame').textContent(), selected)
    if (expectAI) {
      await aiZoom.check()
      await desktop.getByRole('button', { name: 'AI', exact: true }).click()
      await desktop.locator('figure canvas[aria-label="AI detail"]').waitFor()
      await desktop.getByText(/AI Zoom can introduce details|AI may invent/i).first().waitFor()
      await desktop.getByRole('button', { name: 'Enhanced', exact: true }).last().click()
      await desktop.locator('figure canvas[aria-label="Enhanced detail"]').waitFor()
    }
    const openEnhanced = desktop.getByRole('button', { name: 'Open Enhanced snapshot in viewer' })
    await openEnhanced.press('Enter')
    const viewer = desktop.getByRole('dialog', { name: 'Snapshot viewer' })
    await viewer.getByRole('img', { name: 'Enhanced', exact: true }).waitFor()
    await viewer.getByRole('button', { name: 'Original', exact: true }).click()
    await viewer.getByRole('img', { name: 'Original', exact: true }).waitFor()
    await viewer.getByRole('button', { name: 'Enhanced', exact: true }).click()
    await viewer.getByRole('img', { name: 'Enhanced', exact: true }).waitFor()
    assert.equal(await viewer.evaluate(node => node.clientWidth === innerWidth && node.clientHeight === innerHeight), true)
    const fullscreen = viewer.getByRole('button', { name: 'Fullscreen', exact: true })
    if (await fullscreen.isVisible()) {
      await fullscreen.click()
      await desktop.waitForFunction(() => document.fullscreenElement?.classList.contains('viewer-surface'))
      await viewer.getByRole('button', { name: 'Exit fullscreen', exact: true }).click()
      await desktop.waitForFunction(() => !document.fullscreenElement)
    }
    await desktop.screenshot({ path: 'artifacts/enhanced-viewer.png' })
    await desktop.keyboard.press('Escape')
    await viewer.waitFor({ state: 'hidden' })
    assert.equal(await openEnhanced.evaluate(node => node === document.activeElement), true)
    await desktop.getByRole('button', { name: 'Wipe', exact: true }).click()
    await desktop.getByRole('slider', { name: 'Wipe position' }).press('End')
    await desktop.getByRole('button', { name: '1:1 output pixels' }).click()
    await desktop.getByRole('region', { name: 'Wipe pixels' }).waitFor()
    await desktop.getByRole('button', { name: 'Open snapshot viewer', exact: true }).click()
    await viewer.getByRole('img', { name: 'Enhanced', exact: true }).waitFor()
    await viewer.getByRole('button', { name: 'Close', exact: true }).click()
    await desktop.getByRole('button', { name: '1:1 output pixels' }).click()
    await desktop.getByRole('button', { name: 'Side by side', exact: true }).click()
    await verifyLayout(desktop)
    await desktop.screenshot({ path: 'artifacts/desktop.png', fullPage: true })

    const [snapshotResponse] = await Promise.all([desktop.waitForResponse(response => response.url().endsWith('/api/snapshots/save') && response.ok()),
      desktop.getByRole('button', { name: 'Save snapshot' }).click()])
    const snapshot = await snapshotResponse.json()
    assert.equal(snapshot.pipelineVersion, 'enhanced-v2')
    const exactExport = await desktop.locator('figure canvas[aria-label="Enhanced detail"]').evaluate(async (view, id: string) => {
      if (!(view instanceof HTMLCanvasElement)) return false
      const response = await fetch(`/api/vault/snapshots/${id}/enhanced.png`)
      const image = await createImageBitmap(await response.blob())
      const decoded = document.createElement('canvas')
      decoded.width = image.width
      decoded.height = image.height
      const context = decoded.getContext('2d')!
      context.drawImage(image, 0, 0)
      const expected = view.getContext('2d')!.getImageData(0, 0, view.width, view.height).data
      const actual = context.getImageData(0, 0, decoded.width, decoded.height).data
      image.close()
      return decoded.width === view.width && decoded.height === view.height && expected.every((value, i) => value === actual[i])
    }, snapshot.id)
    assert.equal(exactExport, true, 'Saved PNG differs from the Detail inspector canvas')
    if (expectAI) {
      await aiZoom.uncheck()
      await desktop.getByRole('button', { name: 'AI', exact: true }).waitFor({ state: 'hidden' })
      await desktop.locator('figure canvas[aria-label="Enhanced detail"]').waitFor()
      assert.equal(await desktop.getByTestId('inspected-frame').textContent(), selected)
    }
    await desktop.getByText('browser-fixture.mp4', { exact: true }).first().waitFor()
    await desktop.getByRole('spinbutton', { name: 'Seek to (seconds)' }).fill('0.8')
    await Promise.all([desktop.waitForResponse(r => r.url().endsWith('/api/sources/playback') && r.ok()), desktop.getByRole('button', { name: 'Seek', exact: true }).click()])
    await desktop.getByRole('button', { name: 'Pause playback' }).click()
    await desktop.getByRole('button', { name: 'Resume playback' }).click()
    await desktop.getByRole('button', { name: 'Original', exact: true }).click()
    await desktop.locator('.stage canvas[data-original="true"]').waitFor()
    await recordingMode.selectOption('enhanced')
    await recordingMode.selectOption('original')
    const [started] = await Promise.all([
      desktop.waitForResponse(response => response.url().endsWith('/api/recording/start') && response.ok()),
      desktop.getByRole('button', { name: 'Start recording' }).click(),
    ])
    assert.equal((await started.json()).mode, 'original')
    await desktop.getByRole('button', { name: 'Stop recording' }).waitFor()
    await desktop.locator('.record-state').filter({ hasText: /^Recording$/ }).waitFor()
    await delay(5200)
    await desktop.getByRole('button', { name: 'Stop recording' }).click()
    await desktop.getByRole('button', { name: 'Start recording' }).waitFor()
    await recordingMode.selectOption('enhanced')
    const [enhancedStarted] = await Promise.all([desktop.waitForResponse(r => r.url().endsWith('/api/recording/start') && r.ok()),
      desktop.getByRole('button', { name: 'Start recording' }).click()])
    assert.equal((await enhancedStarted.json()).mode, 'enhanced')
    await desktop.locator('.record-state').filter({ hasText: /^Recording$/ }).waitFor()
    await desktop.locator('.stage canvas[data-original="true"]').waitFor()
    await delay(1200)
    await desktop.getByRole('button', { name: 'Stop recording' }).click()
    await desktop.getByRole('button', { name: 'Start recording' }).waitFor()
    await desktop.getByRole('link', { name: 'Vault', exact: true }).click()
    await desktop.getByRole('heading', { name: 'Recordings vault' }).waitFor()
    await desktop.getByRole('button', { name: 'Snapshots' }).click()
    const [download] = await Promise.all([desktop.waitForEvent('download'), desktop.getByRole('link', { name: 'Raw crop', exact: true }).click()])
    assert.equal(download.suggestedFilename(), 'raw_crop.png')
    const [enhancedDownload] = await Promise.all([desktop.waitForEvent('download'), desktop.getByRole('link', { name: 'Download Enhanced PNG', exact: true }).click()])
    assert.equal(enhancedDownload.suggestedFilename(), 'enhanced.png')
    await desktop.getByRole('img', { name: 'Enhanced detail' }).waitFor()
    await desktop.getByRole('button', { name: 'Open Enhanced snapshot in viewer' }).click()
    await viewer.getByRole('img', { name: 'Enhanced', exact: true }).waitFor()
    await viewer.getByRole('button', { name: 'Original', exact: true }).click()
    await viewer.getByRole('img', { name: 'Original', exact: true }).waitFor()
    if (expectAI) {
      await viewer.getByRole('button', { name: 'AI', exact: true }).click()
      await viewer.getByRole('img', { name: 'AI', exact: true }).waitFor()
    }
    await viewer.getByRole('button', { name: 'Close', exact: true }).click()
    if (expectAI) await desktop.getByRole('link', { name: 'AI crop', exact: true }).waitFor()
    await desktop.screenshot({ path: 'artifacts/vault-snapshots.png', fullPage: true })
    await desktop.getByRole('button', { name: 'Recordings', exact: true }).click()
    const originalRecording = desktop.getByRole('row').filter({ has: desktop.getByRole('cell', { name: 'Original quality', exact: true }) })
    const enhancedRecording = desktop.getByRole('row').filter({ has: desktop.getByRole('cell', { name: 'Enhanced', exact: true }) })
    await originalRecording.getByRole('button', { name: 'Play', exact: true }).click()
    const video = desktop.locator('video').first()
    await video.waitFor()
    const playback = await video.evaluate(async node => {
      if (!(node instanceof HTMLVideoElement)) throw new Error('Expected a video player.')
      await node.play()
      node.currentTime = Math.min(0.3, node.duration / 2)
      return { duration: node.duration, width: node.videoWidth, height: node.videoHeight }
    })
    assert.ok(playback.duration >= 4, `Expected roughly five seconds of recording, got ${playback.duration}`)
    assert.deepEqual([playback.width, playback.height], [320, 180])
    await desktop.screenshot({ path: 'artifacts/vault-recordings.png', fullPage: true })
    await desktop.getByRole('button', { name: 'Close', exact: true }).click()
    await originalRecording.getByRole('button', { name: 'Delete', exact: true }).click()
    await desktop.getByRole('button', { name: 'Delete recording', exact: true }).click()
    await originalRecording.waitFor({ state: 'hidden' })
    await enhancedRecording.getByRole('button', { name: 'Play', exact: true }).click()
    await video.waitFor()
    const enhancedSize = await video.evaluate(async node => {
      if (!(node instanceof HTMLVideoElement)) throw new Error('Expected a video player.')
      await node.play()
      return [node.videoWidth, node.videoHeight]
    })
    assert.deepEqual(enhancedSize, [1280, 720])
    await desktop.getByRole('button', { name: 'Close', exact: true }).click()
    await desktop.getByRole('link', { name: 'Live', exact: true }).click()
    await desktop.getByRole('button', { name: 'Disconnect' }).click()
    await desktop.getByRole('button', { name: /This device’s camera/i }).click()
    await desktop.screenshot({ path: 'artifacts/device-camera.png', fullPage: true })
    await dialog.getByRole('button', { name: 'Turn on camera' }).click()
    await dialog.waitFor({ state: 'hidden' })
    await desktop.getByText('This device’s camera', { exact: true }).waitFor()
    await desktop.locator('.stage canvas[data-frame]').waitFor()
    await desktop.getByRole('link', { name: 'Vault', exact: true }).click()
    await desktop.getByRole('heading', { name: 'Recordings vault' }).waitFor()
    async function previewFrame() {
      const view = await fetch(`${host}/api/preview`)
      const header = view.headers.get('X-FrameShift')
      await view.body?.cancel()
      assert.ok(header)
      return JSON.parse(header).frame as number
    }
    const before = await previewFrame()
    await delay(350)
    assert.ok(await previewFrame() > before)
    await desktop.getByRole('link', { name: 'Live', exact: true }).click()
    await desktop.getByRole('button', { name: 'Disconnect' }).click()
    await desktop.getByRole('heading', { name: 'Choose a video source' }).waitFor()
    assert.equal((await fetch(`${host}/api/health`).then(r => r.json())).kind, 'none')

    const narrow = await browser.newPage({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 } })
    narrow.setDefaultTimeout(8000)
    observe(narrow)
    await narrow.goto(host)
    await narrow.getByRole('heading', { name: 'Choose a video source' }).waitFor()
    assert.equal(await narrow.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await narrow.screenshot({ path: 'artifacts/narrow-start.png', fullPage: true })
    await narrow.getByRole('button', { name: 'Network camera' }).click()
    const narrowDialog = narrow.getByRole('dialog', { name: 'Choose a source' })
    await narrowDialog.getByRole('textbox', { name: 'Direct video address' }).waitFor()
    await narrow.screenshot({ path: 'artifacts/narrow-source-dialog.png', fullPage: true })
    await narrow.keyboard.press('Escape')
    await narrowDialog.waitFor({ state: 'hidden' })
    await narrow.getByRole('button', { name: 'Video file' }).click()
    await narrowDialog.getByLabel('Choose a video').setInputFiles(fixture)
    await narrowDialog.getByRole('button', { name: 'Open video' }).click()
    await narrowDialog.waitFor({ state: 'hidden' })
    await narrow.locator('.stage canvas[data-frame]').waitFor()
    await narrow.locator('.stage').scrollIntoViewIfNeeded()
    await narrow.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.stage-actions button')?.disabled && (document.querySelector('.stage-image')?.getBoundingClientRect().width ?? 0) > 0)
    const image = await narrow.locator('.stage-image').boundingBox()
    assert.ok(image)
    const touch = await narrow.context().newCDPSession(narrow)
    const contact = (x: number, y: number) => ({ x: image.x + image.width * x, y: image.y + image.height * y })
    const pinRequest = narrow.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/pin'))
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [contact(.53, .55)] })
    const pinned = (await pinRequest).postDataJSON().frame as number
    for (const step of [1, 2, 3, 4]) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [contact(.53 + .04 * step, .55 + .04 * step)] })
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await narrow.getByTestId('inspected-frame').waitFor().catch(async error => {
      const alerts = await narrow.getByRole('alert').allTextContents()
      throw new Error(`Narrow comparison did not appear: ${[...alerts, ...errors].join('; ')}`, { cause: error })
    })
    assert.equal(await narrow.getByTestId('inspected-frame').textContent(), String(pinned))
    await verifyLayout(narrow)
    await touch.detach()
    await narrow.getByRole('button', { name: 'Enhanced', exact: true }).click()
    await narrow.locator('.stage canvas[data-original="false"]').waitFor()
    await narrow.locator('.grade-adjust summary').click()
    await narrow.locator('.grade-adjust[open]').waitFor()
    await narrow.getByRole('button', { name: 'Color Mixer', exact: true }).tap()
    await narrow.getByRole('group', { name: 'Color Mixer controls', exact: true }).waitFor()
    await verifyLayout(narrow)
    await narrow.screenshot({ path: 'artifacts/enhanced-controls-narrow.png', fullPage: true })
    await narrow.locator('.grade-adjust summary').click()
    const narrowTrigger = narrow.getByRole('button', { name: 'Open Enhanced snapshot in viewer' })
    await narrowTrigger.scrollIntoViewIfNeeded()
    await narrowTrigger.tap()
    const narrowViewer = narrow.getByRole('dialog', { name: 'Snapshot viewer' })
    await narrowViewer.getByRole('img', { name: 'Enhanced', exact: true }).waitFor()
    assert.equal(await narrowViewer.evaluate(node => node.clientWidth === innerWidth && node.scrollWidth <= innerWidth), true)
    await narrow.screenshot({ path: 'artifacts/enhanced-viewer-narrow.png' })
    await narrowViewer.getByRole('button', { name: 'Close', exact: true }).tap()
    await narrow.screenshot({ path: 'artifacts/narrow.png', fullPage: true })
  } finally {
    await browser.close()
  }
  assert.deepEqual(errors, [])
  const diagnostics = process.env.FRAMESHIFT_APP_DIR
    ? stderr.split('\n').filter(line => line !== '$ vite build' && !/^(Installed|Uninstalled) \d+ packages? in \S+$/.test(line)).join('\n')
    : stderr
  assert.equal(diagnostics, '')
  console.log(`Browser smoke passed (${expectAI ? 'real ONNX' : 'CPU-only'}) at 1440 × 900 and 390 × 844 with Pixel touch emulation: camera, video file, snapshots, and recording playback.`)
} finally {
  if (service.exitCode === null && service.signalCode === null) {
    const exit = once(service, 'exit')
    service.kill()
    await exit
  }
  await rm(temp, { recursive: true, force: true })
}
