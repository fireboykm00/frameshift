import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaults, isBox, isFilters } from '../contracts/index.ts'
import { enhance, gammaTable, localContrast, toLab } from '../engine/enhance.ts'
import { FrameRing, LiveQueue } from '../engine/frames.ts'
import { clampBox, dragBox, fit, sourcePoint } from '../engine/geometry.ts'
import { demoWidth, demoHeight, syntheticFrame } from '../engine/synthetic.ts'
import { rawCrop, upscale, zoom } from '../engine/zoom.ts'

const generation = '95e1137d-ee7c-42a7-b7dc-828ae8379999'
const tiny = { generation, frame: 1, capturedAt: 0, width: 2, height: 2,
  pixels: Uint8ClampedArray.of(1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255) }

test('synthetic footage is deterministic and advances', () => {
  assert.deepEqual(syntheticFrame(12), syntheticFrame(12))
  assert.notDeepEqual(syntheticFrame(12), syntheticFrame(13))
  assert.equal(syntheticFrame(12).length, demoWidth * demoHeight * 4)
})

test('the latest slot and ring stay bounded and reject a previous generation', () => {
  const ring = new FrameRing()
  for (let frame = 1; frame <= 20; frame++) ring.add({ ...tiny, frame })
  assert.equal(ring.latest()?.frame, 20)
  assert.equal(ring.size, 8)
  assert.equal(ring.find({ generation, frame: 12 }), undefined)
  assert.equal(ring.find({ generation, frame: 13 })?.frame, 13)
  ring.add({ ...tiny, generation: 'a different generation' })
  assert.equal(ring.size, 1)
  assert.equal(ring.find({ generation, frame: 20 }), undefined)
})

test('overload replaces pending work and a late old-source completion is dropped', () => {
  const queue = new LiveQueue()
  queue.reset(generation)
  queue.offer(tiny)
  assert.equal(queue.take(), tiny)
  for (let frame = 2; frame <= 100; frame++) queue.offer({ ...tiny, frame })
  assert.equal(queue.take(), undefined)
  assert.equal(queue.complete(), tiny)
  assert.equal(queue.take()?.frame, 100)
  const next = '95e1137d-ee7c-42a7-b7dc-828ae8379998'
  queue.reset(next)
  queue.offer({ ...tiny, generation: next })
  queue.offer({ ...tiny, frame: 101 })
  assert.equal(queue.take(), undefined)
  assert.equal(queue.complete(), undefined)
  assert.equal(queue.take()?.generation, next)
})

test('ROI maps through letterboxing and resize, normalizes reverse drag, and clamps to source', () => {
  const area = fit(400, 400, 640, 360)
  assert.deepEqual(area, { x: 0, y: 87.5, width: 400, height: 225 })
  assert.deepEqual(sourcePoint({ x: 200, y: 200 }, area, 640, 360), { x: 320, y: 180 })
  assert.deepEqual(sourcePoint({ x: 400, y: 400 }, area, 640, 360), { x: 640, y: 360 })
  assert.deepEqual(sourcePoint({ x: 100, y: 100 }, fit(200, 200, 640, 360), 640, 360), { x: 320, y: 180 })
  assert.deepEqual(dragBox({ x: 639, y: 500 }, { x: 20, y: 11 }, 640, 360),
    { x: 20, y: 11, width: 320, height: 320 })
  assert.deepEqual(clampBox({ x: 638, y: 357, width: 999, height: 999 }, 640, 360),
    { x: 638, y: 357, width: 2, height: 3 })
})

test('gamma LUT caches a rounded setting and brightens midtones', () => {
  assert.equal(gammaTable(1)[79], 79)
  assert.equal(gammaTable(2), gammaTable(2.001))
  assert.ok((gammaTable(2)[79] ?? 0) > 79)
  assert.equal(gammaTable(2)[0], 0)
  assert.equal(gammaTable(2)[255], 255)
})

test('live stages match the deterministic filter-order fixture', () => {
  const pixels = new Uint8ClampedArray(4 * 4 * 4)
  for (let i = 0; i < pixels.length; i += 4) pixels.set([24 + i, 37 + i, 49 + i, 255], i)
  const result = enhance(pixels, 4, 4, { denoise: 0.75, brightness: 1.65, contrast: 1.5 }, pixels.map((v, i) => i % 4 === 3 ? v : v + 9))
  assert.deepEqual(Array.from(result.slice(20, 44)), [179, 194, 208, 255, 181, 196, 209, 255, 181, 196, 209, 255, 184, 198, 211, 255, 187, 201, 214, 255, 189, 203, 215, 255])
})

test('CLAHE changes lightness while preserving chroma within RGB round-trip tolerance', () => {
  const rgb = Uint8ClampedArray.from({ length: 32 * 32 * 4 }, (_, i) => {
    const band = Math.floor(i / 4) % 32
    return [48 + band, 64 + band, 79 + band, 255][i % 4] ?? 0
  })
  const [l, a, b] = toLab(52, 68, 83)
  localContrast(rgb, 32, 32, 2)
  const [nextL, nextA, nextB] = toLab(rgb[16] ?? 0, rgb[17] ?? 0, rgb[18] ?? 0)
  assert.ok(Math.abs(nextL - l) > 0.1)
  assert.ok(Math.abs(nextA - a) < 1.5)
  assert.ok(Math.abs(nextB - b) < 1.5)
})

test('zoom reads exact source pixels and produces a matched baseline at 4×', () => {
  const box = { x: 1, y: 0, width: 1, height: 2 }
  const raw = rawCrop(tiny, box)
  assert.deepEqual(raw, Uint8ClampedArray.of(4, 5, 6, 255, 10, 11, 12, 255))
  const result = zoom(tiny, box)
  assert.equal(result.original.length, 4 * 8 * 4)
  assert.deepEqual(result.original, upscale(raw, 1, 2))
  assert.equal(result.enhanced.length, result.original.length)
  assert.notDeepEqual(result.enhanced, result.original)
  assert.equal(tiny.pixels[4], 4)
})

test('runtime validation rejects malformed input', () => {
  assert.equal(isFilters(defaults), true)
  assert.equal(isFilters({ ...defaults, brightness: Infinity }), false)
  assert.equal(isBox({ x: -1, y: 2, width: 10, height: 20 }), false)
})
