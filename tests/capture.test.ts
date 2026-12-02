import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Frame } from '../engine/frames.ts'
import { fuse } from '../engine/fusion.ts'
import { rawCrop } from '../engine/zoom.ts'
import { listCameras, mediaAvailable, openSource } from '../service/source.ts'

const generation = 'capture-test'

test('synthetic delivers before open resolves and stops silently', async () => {
  const frames: Frame[] = []
  const ended: string[] = []
  const source = await openSource({ kind: 'synthetic' }, generation, frame => frames.push(frame), message => ended.push(message))
  assert.ok(frames.length > 0)
  assert.equal(frames[0]?.generation, generation)
  assert.equal(frames[0]?.pixels.length, 640 * 360 * 4)
  await Promise.all([source.stop(), source.stop()])
  const count = frames.length
  await delay(80)
  assert.equal(frames.length, count)
  assert.deepEqual(ended, [])
  assert.ok((await listCameras()).every(camera => /^\/dev\/video\d+$/.test(camera.id) && camera.label))
})

test('invalid source arguments fail before starting capture', async () => {
  const unexpected = () => assert.fail('No callbacks expected before startup')
  await assert.rejects(openSource({ kind: 'network', url: 'file:///tmp/example.mp4', label: 'bad' }, generation, unexpected, unexpected), /URL/)
  await assert.rejects(openSource({ kind: 'usb', device: '/dev/../tmp/video0', label: 'bad' }, generation, unexpected, unexpected), /V4L2/)
  await assert.rejects(openSource({ kind: 'file', path: 'movie.mp4', loop: false, label: 'bad', seek: NaN }, generation, unexpected, unexpected), /seek/)
})

test('missing configured FFmpeg rejects without an end callback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'frameshift-no-ffmpeg-'))
  const previous = process.env.FRAMESHIFT_FFMPEG
  process.env.FRAMESHIFT_FFMPEG = join(dir, 'missing-ffmpeg')
  try {
    assert.equal(await mediaAvailable(), false)
    const path = join(dir, 'movie.mp4')
    await writeFile(path, '')
    const unexpected = () => assert.fail('No callbacks expected before startup')
    await assert.rejects(openSource({ kind: 'file', path, loop: false, label: 'Fixture' }, generation, unexpected, unexpected), /FFmpeg/)
  } finally {
    if (previous === undefined) delete process.env.FRAMESHIFT_FFMPEG
    else process.env.FRAMESHIFT_FFMPEG = previous
    await rm(dir, { force: true, recursive: true })
  }
})

const bin = process.env.FRAMESHIFT_FFMPEG || 'ffmpeg'
function supportsSeekableFd() {
  try {
    return /^\s+fd$/m.test(execFileSync(bin, ['-protocols'], { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }))
  } catch { return false }
}

test('FFmpeg fixture: seek, contain, EOF, loop, Linux pause/resume and stop', { timeout: 12_000 }, async t => {
  if (!await mediaAvailable() || !supportsSeekableFd()) return t.skip('No FFmpeg with seekable fd support')
  const dir = await mkdtemp(join(tmpdir(), 'frameshift-capture-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const path = join(dir, 'portrait.mp4')
  execFileSync(bin, ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=120x180:r=10:d=0.5',
    '-f', 'lavfi', '-i', 'color=blue:s=120x180:r=10:d=0.5', '-filter_complex_threads', '1',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-c:v', 'mpeg4', '-movflags', '+faststart', path], { timeout: 2500 })

  const ended = Promise.withResolvers<string>()
  const frames: Frame[] = []
  const playback = await openSource({ kind: 'file', path, label: 'Fixture', loop: false, seek: 0.9 }, generation,
    frame => frames.push(frame), ended.resolve)
  t.after(() => playback.stop())
  const pixels = frames[0]?.pixels
  assert.ok(pixels)
  assert.deepEqual(pixels.slice(0, 4), Uint8ClampedArray.of(0, 0, 0, 255))
  const center = ((360 / 2) * 640 + 640 / 2) * 4
  assert.ok((pixels[center + 2] ?? 0) > 240, 'seek should land in the blue half')
  assert.match(await ended.promise, /ended/i)
  assert.equal(frames.length, 1)
  await playback.stop()

  let count = 0
  const next = Promise.withResolvers<void>()
  const loop = await openSource({ kind: 'file', path, label: 'Fixture', loop: true }, generation,
    () => { if (++count === 12) next.resolve() }, () => assert.fail('Loop should stay open'))
  t.after(() => loop.stop())
  if (process.platform === 'linux') {
    assert.ok(loop.pause && loop.resume)
    loop.pause()
    const before = count
    await delay(250)
    assert.equal(count, before)
    loop.resume()
  }
  await next.promise // More frames than one run of the fixture.
  loop.pause?.()
  await loop.stop()

  const invalid = join(dir, 'not-a-video.mp4')
  await writeFile(invalid, 'not a video')
  await assert.rejects(openSource({ kind: 'file', path: invalid, label: 'bad', loop: false }, generation,
    () => assert.fail('No frame expected'), () => assert.fail('Startup failure must reject instead')), /FFmpeg/)

  const fixture = await readFile(path)
  const server = createServer((req, res) => {
    if (req.url === '/forbidden') {
      res.writeHead(302, { Location: `file://${path}` }).end()
    } else {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fixture.length }).end(fixture)
    }
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}`
  const networkEof = Promise.withResolvers<string>()
  const network = await openSource({ kind: 'network', url, label: 'fixture HTTP' }, generation,
    frame => assert.equal(frame.pixels.length, 640 * 360 * 4), networkEof.resolve)
  t.after(() => network.stop())
  assert.match(await networkEof.promise, /closed/i)
  await assert.rejects(openSource({ kind: 'network', url: `${url}/forbidden`, label: 'bad redirect' }, generation,
    () => assert.fail('No local file frames expected'), () => assert.fail('No onEnd expected')), /FFmpeg/)
})

const width = 72
const height = 56
const roi = { x: 4, y: 4, width: 58, height: 44 }
function texture(x: number, y: number) {
  return 126 + 27 * Math.sin(x * 0.29 + y * 0.11) + 29 * Math.cos(y * 0.36 - x * 0.16)
    + 26 * Math.sin((x + y) * 0.41) + 13 * Math.cos((x - y) * 0.75)
}
function fixture(frame: number, dx = 0, dy = 0, noise = false, pattern = texture): Frame {
  const pixels = new Uint8ClampedArray(width * height * 4)
  let seed = frame
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const value = pattern(x - dx, y - dy) + (noise ? (seed >>> 24) % 25 - 12 : 0)
      pixels.set([value, value + 4, value - 5, 255], (y * width + x) * 4)
    }
  }
  return { generation, frame, width, height, pixels, capturedAt: frame * 40 }
}

function mse(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  let error = 0
  for (let i = 0; i < a.length; i += 4) error += ((a[i] ?? 0) - (b[i] ?? 0)) ** 2
  return error / (a.length / 4)
}

test('fusion aligns short signed translations and reduces noise at source resolution', () => {
  const expected = rawCrop(fixture(1), roi)
  const reference = fixture(2, 0, 0, true)
  const original = rawCrop(reference, roi)
  const shifted = fixture(3, 3, -2, true)
  const { pixels, framesUsed } = fuse(reference, [shifted, reference, shifted, fixture(4, -2, 1, true)], roi)
  assert.equal(framesUsed, 3)
  assert.equal(pixels.length, original.length)
  assert.ok(mse(pixels, expected) < mse(original, expected) * 0.6)
  assert.deepEqual(rawCrop(reference, roi), original)
})

test('fusion falls back for foreign generations, unrelated and repetitive patterns', () => {
  const reference = fixture(1, 0, 0, true)
  const foreign = { ...fixture(2, 2, 1), generation: 'retired-source' }
  const cut = fixture(3, 0, 0, false, (x, y) => 190 + 55 * Math.sin(x - y))
  assert.deepEqual(fuse(reference, [], roi), { pixels: rawCrop(reference, roi), framesUsed: 1 })
  assert.deepEqual(fuse(reference, [foreign, cut], roi), { pixels: rawCrop(reference, roi), framesUsed: 1 })

  const stripes = (x: number) => 116 + 70 * Math.sin(x * Math.PI / 2)
  const ambiguous = fixture(4, 0, 0, false, stripes)
  assert.deepEqual(fuse(ambiguous, [fixture(5, 1, -1, false, stripes)], roi),
    { pixels: rawCrop(ambiguous, roi), framesUsed: 1 })
})

test('fusion keeps reference pixels in a nonoverlap strip or at an occlusion', () => {
  const reference = fixture(1, 0, 0, true)
  const shifted = fixture(2, -3, 1)
  for (let y = 13; y < 19; y++) for (let x = 14; x < 20; x++) shifted.pixels.set([255, 0, 255, 255], (y * width + x) * 4)
  const box = { x: 0, y: 0, width: 54, height: 46 }
  const original = rawCrop(reference, box)
  const result = fuse(reference, [shifted], box)
  assert.equal(result.framesUsed, 2)
  assert.deepEqual(result.pixels.slice(0, 3 * 4), original.slice(0, 3 * 4))
  const occluded = (14 * box.width + 18) * 4
  assert.deepEqual(result.pixels.slice(occluded, occluded + 4), original.slice(occluded, occluded + 4))
})