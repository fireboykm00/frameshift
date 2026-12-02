import { defaults, zoomScale, type Box } from '../contracts/index.ts'
import { enhance } from './enhance.ts'
import type { Frame } from './frames.ts'

export function rawCrop(frame: Frame, box: Box) {
  const crop = new Uint8ClampedArray(box.width * box.height * 4)
  for (let y = 0; y < box.height; y++) {
    const from = ((box.y + y) * frame.width + box.x) * 4
    crop.set(frame.pixels.subarray(from, from + box.width * 4), y * box.width * 4)
  }
  return crop
}

export function upscale(input: Uint8ClampedArray, width: number, height: number) {
  const targetWidth = width * zoomScale
  const targetHeight = height * zoomScale
  const output = new Uint8ClampedArray(targetWidth * targetHeight * 4)
  for (let y = 0; y < targetHeight; y++) {
    const sy = Math.max(0, Math.min(height - 1, (y + 0.5) / zoomScale - 0.5))
    const y0 = Math.floor(sy)
    const y1 = Math.ceil(sy)
    const fy = sy - y0
    for (let x = 0; x < targetWidth; x++) {
      const sx = Math.max(0, Math.min(width - 1, (x + 0.5) / zoomScale - 0.5))
      const x0 = Math.floor(sx)
      const x1 = Math.ceil(sx)
      const fx = sx - x0
      const i = (y * targetWidth + x) * 4
      for (let c = 0; c < 3; c++) {
        const top = (input[(y0 * width + x0) * 4 + c] ?? 0) * (1 - fx) + (input[(y0 * width + x1) * 4 + c] ?? 0) * fx
        const bottom = (input[(y1 * width + x0) * 4 + c] ?? 0) * (1 - fx) + (input[(y1 * width + x1) * 4 + c] ?? 0) * fx
        output[i + c] = top * (1 - fy) + bottom * fy
      }
      output[i + 3] = 255
    }
  }
  return output
}

export function zoom(frame: Frame, box: Box) {
  const raw = rawCrop(frame, box)
  const enhanced = enhance(raw, box.width, box.height, defaults)
  return { original: upscale(raw, box.width, box.height), enhanced: upscale(enhanced, box.width, box.height) }
}
