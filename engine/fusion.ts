import type { Box } from '../contracts/index.ts'
import type { Frame } from './frames.ts'
import { clampBox } from './geometry.ts'

const radius = 4
const grid = 24
const maxNeighbors = 7 // The capture ring holds at most eight frames, including the reference.
const maxColorDelta = 30
const anchorWeight = 2

function luma(pixels: Uint8ClampedArray, i: number) {
  return 54 * (pixels[i] ?? 0) + 183 * (pixels[i + 1] ?? 0) + 19 * (pixels[i + 2] ?? 0)
}

function patchLuma(pixels: Uint8ClampedArray, i: number, stride: number) {
  // 2×2 averaging makes shift selection less sensitive to single-pixel noise.
  return (luma(pixels, i) + luma(pixels, i + 4) + luma(pixels, i + stride) + luma(pixels, i + stride + 4)) / 1024
}

function samples(frame: Frame, box: Box) {
  // Use the same sample positions for every shift so large shifts do not win
  // simply because they compare fewer pixels near an image edge.
  const x0 = Math.max(box.x, radius)
  const y0 = Math.max(box.y, radius)
  const w = Math.min(box.x + box.width - 1, frame.width - radius - 1) - x0
  const h = Math.min(box.y + box.height - 1, frame.height - radius - 1) - y0
  const nx = Math.min(grid, w)
  const ny = Math.min(grid, h)
  if (nx < 6 || ny < 6) return

  const indices = new Int32Array(nx * ny)
  const values = new Float32Array(nx * ny)
  const stride = frame.width * 4
  let sum = 0
  let squares = 0
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      // Stagger the sampling grid across rows and columns to reduce aliasing.
      const sx = x0 + Math.floor((x + (y % 2 ? 0.25 : 0.75)) * w / nx)
      const sy = y0 + Math.floor((y + (x % 2 ? 0.75 : 0.25)) * h / ny)
      const k = y * nx + x
      const i = sy * stride + sx * 4
      const v = patchLuma(frame.pixels, i, stride)
      indices[k] = i
      values[k] = v
      sum += v
      squares += v * v
    }
  }
  const variance = squares / values.length - (sum / values.length) ** 2
  if (variance < 8 ** 2) return // Little texture: translation is not reliable.
  return { indices, values, variance, stride }
}

function align(reference: NonNullable<ReturnType<typeof samples>>, candidate: Frame) {
  const { indices, values, variance, stride } = reference
  let best = Infinity
  let runnerUp = Infinity
  let shift = { x: 0, y: 0 }
  for (let y = -radius; y <= radius; y++) {
    for (let x = -radius; x <= radius; x++) {
      const delta = y * stride + x * 4
      let error = 0
      for (let s = 0; s < indices.length; s++) {
        const d = (values[s] ?? 0) - patchLuma(candidate.pixels, (indices[s] ?? 0) + delta, stride)
        error += Math.min(d * d, 48 ** 2) // Limit the influence of occlusions.
      }
      const score = error / indices.length
      if (score < best) {
        runnerUp = best
        best = score
        shift = { x, y }
      } else if (score < runnerUp) {
        runnerUp = score
      }
    }
  }
  // Reject bad matches and multiple equally plausible shifts (e.g. stripes).
  if (best > Math.min(16 ** 2, variance * 0.45) || runnerUp - best < Math.max(8, best * 0.20)) return
  return shift
}

/**
 * Conservative temporal denoising at capture resolution, not super-resolution.
 * Accepts only short integer translations with a clear match; rotation, scale,
 * moving objects and subpixel shifts are not modeled. Rejected observations
 * (including nonoverlap and large RGB changes) leave the reference in place.
 * Searches at most 7 × 81 × 576 patches and blends at most a 320×320 ROI.
 */
export function fuse(frame: Frame, neighbors: readonly Frame[], box: Box): { pixels: Uint8ClampedArray<ArrayBuffer>; framesUsed: number } {
  box = clampBox(box, frame.width, frame.height)
  const pixels = new Uint8ClampedArray(box.width * box.height * 4)
  for (let y = 0; y < box.height; y++) {
    const i = ((box.y + y) * frame.width + box.x) * 4
    pixels.set(frame.pixels.subarray(i, i + box.width * 4), y * box.width * 4)
  }
  const result = { pixels, framesUsed: 1 }
  if (!neighbors.length) return result
  const reference = samples(frame, box)
  if (!reference) return result

  const seen = new Set([frame.frame])
  let sums: Uint16Array | undefined
  let counts: Uint8Array | undefined
  for (let n = 0; n < Math.min(neighbors.length, maxNeighbors + 1) && seen.size <= maxNeighbors; n++) {
    const candidate = neighbors[n]
    if (!candidate || candidate.generation !== frame.generation || candidate.width !== frame.width
      || candidate.height !== frame.height || candidate.pixels.length !== frame.pixels.length
      || seen.has(candidate.frame)) continue
    seen.add(candidate.frame)
    const shift = align(reference, candidate)
    if (!shift) continue
    const colors = sums ??= new Uint16Array(pixels.length)
    const weights = counts ??= new Uint8Array(pixels.length / 4)
    let contributed = false
    const x0 = Math.max(0, -box.x - shift.x)
    const x1 = Math.min(box.width, frame.width - box.x - shift.x)
    const y0 = Math.max(0, -box.y - shift.y)
    const y1 = Math.min(box.height, frame.height - box.y - shift.y)
    for (let y = y0; y < y1; y++) {
      let i = (y * box.width + x0) * 4
      let j = ((box.y + y + shift.y) * frame.width + box.x + x0 + shift.x) * 4
      for (let x = x0; x < x1; x++, i += 4, j += 4) {
        if (pixels[i + 3] !== candidate.pixels[j + 3]) continue
        const r = candidate.pixels[j] ?? 0
        const g = candidate.pixels[j + 1] ?? 0
        const b = candidate.pixels[j + 2] ?? 0
        if (Math.abs(r - (pixels[i] ?? 0)) > maxColorDelta || Math.abs(g - (pixels[i + 1] ?? 0)) > maxColorDelta
          || Math.abs(b - (pixels[i + 2] ?? 0)) > maxColorDelta) continue
        colors[i] = (colors[i] ?? 0) + r
        colors[i + 1] = (colors[i + 1] ?? 0) + g
        colors[i + 2] = (colors[i + 2] ?? 0) + b
        weights[i / 4] = (weights[i / 4] ?? 0) + 1
        contributed = true
      }
    }
    if (contributed) result.framesUsed++
  }
  if (sums && counts) {
    for (let i = 0; i < pixels.length; i += 4) {
      const weight = counts[i / 4] ?? 0
      if (!weight) continue
      for (let c = i; c < i + 3; c++) pixels[c] = ((pixels[c] ?? 0) * anchorWeight + (sums[c] ?? 0)) / (anchorWeight + weight)
    }
  }
  return result
}