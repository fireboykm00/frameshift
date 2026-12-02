import type { Filters } from '../contracts/index.ts'

const gammaTables = new Map<number, Uint8ClampedArray>()
export function gammaTable(gamma: number): Uint8ClampedArray {
  const key = Math.round(gamma * 100)
  let table = gammaTables.get(key)
  if (!table) {
    table = Uint8ClampedArray.from({ length: 256 }, (_, x) => 255 * (x / 255) ** (100 / key))
    gammaTables.set(key, table)
  }
  return table
}

const linear = Float64Array.from({ length: 256 }, (_, i) => {
  const value = i / 255
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
})
const srgb = Uint8ClampedArray.from({ length: 4097 }, (_, i) => {
  const value = i / 4096
  return 255 * (value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055)
})
const labCurve = Float64Array.from({ length: 4097 }, (_, i) => {
  const value = i / 4096
  return value > 216 / 24389 ? Math.cbrt(value) : (24389 / 27 * value + 16) / 116
})
const index = (value: number) => Math.min(4096, Math.max(0, Math.round(value * 4096)))
const inverseLab = (value: number) => value > 6 / 29 ? value ** 3 : (116 * value - 16) * 27 / 24389

export function toLab(r: number, g: number, b: number): [number, number, number] {
  const red = linear[r] ?? 0
  const green = linear[g] ?? 0
  const blue = linear[b] ?? 0
  const x = labCurve[index((0.4124564 * red + 0.3575761 * green + 0.1804375 * blue) / 0.95047)] ?? 0
  const y = labCurve[index(0.2126729 * red + 0.7151522 * green + 0.072175 * blue)] ?? 0
  const z = labCurve[index((0.0193339 * red + 0.119192 * green + 0.9503041 * blue) / 1.08883)] ?? 0
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)]
}

function writeLab(out: Uint8ClampedArray, i: number, l: number, a: number, b: number) {
  const f = (l + 16) / 116
  const x = inverseLab(f + a / 500) * 0.95047
  const y = inverseLab(f)
  const z = inverseLab(f - b / 200) * 1.08883
  out[i] = srgb[index(3.2404542 * x - 1.5371385 * y - 0.4985314 * z)] ?? 0
  out[i + 1] = srgb[index(-0.969266 * x + 1.8760108 * y + 0.041556 * z)] ?? 0
  out[i + 2] = srgb[index(0.0556434 * x - 0.2040259 * y + 1.0572252 * z)] ?? 0
}

export function localContrast(pixels: Uint8ClampedArray, width: number, height: number, strength: number) {
  if (strength === 0) return
  const tilesX = Math.min(width, 8)
  const tilesY = Math.min(height, 8)
  const labs = new Float32Array(width * height * 3)
  const light = new Uint8ClampedArray(width * height)
  const maps = Array.from({ length: tilesX * tilesY }, () => new Uint32Array(256))
  const populations = new Uint32Array(maps.length)

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x
      const i = p * 4
      const [l, a, b] = toLab(pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0)
      labs[p * 3] = l
      labs[p * 3 + 1] = a
      labs[p * 3 + 2] = b
      light[p] = l * 2.55
      const tile = Math.floor(y * tilesY / height) * tilesX + Math.floor(x * tilesX / width)
      const hist = maps[tile]
      const bin = light[p] ?? 0
      if (hist) hist[bin] = (hist[bin] ?? 0) + 1
      populations[tile] = (populations[tile] ?? 0) + 1
    }
  }

  maps.forEach((hist, tile) => {
    const count = populations[tile] ?? 1
    const limit = Math.max(1, Math.floor(count * strength / 256))
    let excess = 0
    for (let i = 0; i < 256; i++) {
      const bin = hist[i] ?? 0
      excess += Math.max(0, bin - limit)
      hist[i] = Math.min(limit, bin)
    }
    const share = Math.floor(excess / 256)
    const remainder = excess % 256
    let running = 0
    for (let i = 0; i < 256; i++) {
      running += (hist[i] ?? 0) + share + (Math.floor((i + 1) * remainder / 256) - Math.floor(i * remainder / 256))
      hist[i] = Math.round(255 * running / count)
    }
  })

  const blend = Math.min(1, strength / 2) * 0.8
  for (let y = 0; y < height; y++) {
    const ty = Math.max(0, Math.min(tilesY - 1, (y + 0.5) * tilesY / height - 0.5))
    const y0 = Math.floor(ty)
    const y1 = Math.ceil(ty)
    for (let x = 0; x < width; x++) {
      const tx = Math.max(0, Math.min(tilesX - 1, (x + 0.5) * tilesX / width - 0.5))
      const x0 = Math.floor(tx)
      const x1 = Math.ceil(tx)
      const p = y * width + x
      const bin = light[p] ?? 0
      const top = (maps[y0 * tilesX + x0]?.[bin] ?? bin) * (1 - tx + x0) + (maps[y0 * tilesX + x1]?.[bin] ?? bin) * (tx - x0)
      const bottom = (maps[y1 * tilesX + x0]?.[bin] ?? bin) * (1 - tx + x0) + (maps[y1 * tilesX + x1]?.[bin] ?? bin) * (tx - x0)
      const mapped = (top * (1 - ty + y0) + bottom * (ty - y0)) / 2.55
      const l = labs[p * 3] ?? 0
      writeLab(pixels, p * 4, l + (mapped - l) * blend, labs[p * 3 + 1] ?? 0, labs[p * 3 + 2] ?? 0)
    }
  }
}

function denoise(source: Uint8ClampedArray, width: number, height: number, strength: number, previous?: Uint8ClampedArray) {
  const result = source.slice()
  if (!strength) return result
  const stride = width * 4
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * stride + x * 4
      for (let c = i; c < i + 3; c++) {
        const value = source[c] ?? 0
        const before = previous?.[c]
        if (before !== undefined) {
          result[c] = Math.abs(before - value) < 18 ? value + strength * 0.65 * (before - value) : value
        } else {
          const neighbors = [source[c - 4], source[c + 4], source[c - stride], source[c + stride]]
          let correction = 0
          for (const neighbor of neighbors) {
            if (neighbor !== undefined && Math.abs(neighbor - value) < 20) correction += neighbor - value
          }
          result[c] = value + correction * strength * 0.16
        }
      }
    }
  }
  return result
}

function sharpen(source: Uint8ClampedArray<ArrayBuffer>, width: number, height: number) {
  const out = source.slice()
  const stride = width * 4
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const offset = y * stride + x * 4
      for (let i = offset; i < offset + 3; i++) {
        const center = source[i] ?? 0
        const around = ((source[i - 4] ?? center) + (source[i + 4] ?? center)
          + (source[i - stride] ?? center) + (source[i + stride] ?? center)) / 4
        out[i] = center + 0.13 * (center - around)
      }
    }
  }
  return out
}

export function enhance(source: Uint8ClampedArray, width: number, height: number, filters: Filters, previous?: Uint8ClampedArray) {
  const pixels = denoise(source, width, height, filters.denoise, previous)
  const table = gammaTable(filters.brightness)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = table[pixels[i] ?? 0] ?? 0
    pixels[i + 1] = table[pixels[i + 1] ?? 0] ?? 0
    pixels[i + 2] = table[pixels[i + 2] ?? 0] ?? 0
  }
  localContrast(pixels, width, height, filters.contrast)
  return sharpen(pixels, width, height)
}
