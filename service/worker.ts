import { parentPort, workerData } from 'node:worker_threads'
import { isFilters, isToken, record, sameFrame } from '../contracts/index.ts'
import { count, isCrop } from '../contracts/product.ts'
import { enhance } from '../engine/enhance.ts'
import { isRawFrame, type Frame } from '../engine/frames.ts'
import { fuse } from '../engine/fusion.ts'
import { demoWidth, demoHeight, syntheticFrame } from '../engine/synthetic.ts'
import { rawCrop, upscale } from '../engine/zoom.ts'

const port = parentPort
if (!port) throw new Error('Worker port missing')
const config: unknown = workerData
if (!record(config)) throw new Error('Worker configuration missing')

if (config.kind === 'capture') {
  const generation = config.generation
  if (!isToken(generation)) throw new Error('Invalid generation')
  let frame = 0
  let latest: Frame | undefined
  let credit = true
  setInterval(() => {
    frame++
    latest = {
      generation, frame, capturedAt: Date.now(), width: demoWidth, height: demoHeight,
      pixels: syntheticFrame(frame),
    }
    if (credit) {
      port.postMessage(latest, [latest.pixels.buffer])
      credit = false
    }
  }, 40)
  port.on('message', (message: unknown) => {
    if (message === 'ready') credit = true
  })
} else if (config.kind === 'live') {
  let previous: Frame | undefined
  port.on('message', (message: unknown) => {
    if (!record(message) || !isRawFrame(message.frame) || !isFilters(message.filters) || !count(message.revision)) {
      throw new Error('Invalid live job')
    }
    const frame = message.frame
    const history = previous?.generation === frame.generation && previous.width === frame.width && previous.height === frame.height
      && frame.frame > previous.frame && frame.frame - previous.frame <= 3
      ? previous.pixels : undefined
    const pixels = enhance(frame.pixels, frame.width, frame.height, message.filters, history)
    previous = frame
    port.postMessage({ frame: { ...frame, pixels }, revision: message.revision }, [pixels.buffer])
  })
} else if (config.kind === 'zoom') {
  port.on('message', (message: unknown) => {
    if (!record(message) || !isToken(message.jobId) || !isRawFrame(message.frame) || !isCrop(message.box, message.frame)
      || !isFilters(message.filters) || !Array.isArray(message.neighbors) || message.neighbors.length > 8) throw new Error('Invalid zoom job')
    const frame = message.frame
    const box = message.box
    const neighbors = message.neighbors.filter(isRawFrame).filter(neighbor => !sameFrame(frame, neighbor))
    const raw = rawCrop(frame, box)
    const { pixels, framesUsed } = fuse(frame, neighbors, box)
    const original = upscale(raw, box.width, box.height)
    const enhanced = upscale(enhance(pixels, box.width, box.height, message.filters), box.width, box.height)
    port.postMessage({ jobId: message.jobId, raw, original, enhanced, framesUsed }, [raw.buffer, original.buffer, enhanced.buffer])
  })
} else {
  throw new Error('Unknown worker kind')
}
