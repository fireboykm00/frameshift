export const demoWidth = 640
export const demoHeight = 360
const w = demoWidth
const h = demoHeight

function rectangle(pixels: Uint8ClampedArray, x: number, y: number, width: number, height: number, rgb: readonly number[]) {
  for (let row = y; row < Math.min(y + height, h); row++) {
    for (let col = Math.max(0, x); col < Math.min(x + width, w); col++) {
      pixels.set(rgb, (row * w + col) * 4)
    }
  }
}

const background = new Uint8ClampedArray(w * h * 4)
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    const side = x < 270 - y * 0.26 || x > 420 + y * 0.43
    const ground = y > 190 + Math.abs(x - 330) * 0.19
    const lit = 26 * Math.exp(-((x - 443) ** 2 / 9300 + (y - 216) ** 2 / 12800))
    const brick = side && (y % 10 === 0 || (x + (Math.floor(y / 10) % 2) * 15) % 30 === 0) ? -5 : 0
    const curb = ground && y < 194 + Math.abs(x - 330) * 0.19
    const level = (curb ? 38 : ground ? 21 : side ? 23 : 12) + lit + brick
    background.set([level * 0.88, level, level * 1.16, 255], (y * w + x) * 4)
  }
}
for (const x of [26, 84, 148, 505, 570]) {
  rectangle(background, x, 48 + x % 17, 35, 69, [10, 17, 24, 255])
  rectangle(background, x + 3, 52 + x % 17, 29, 34, [28, 41, 49, 255])
  rectangle(background, x + 16, 52 + x % 17, 2, 61, [15, 23, 29, 255])
}
rectangle(background, 442, 75, 3, 151, [35, 43, 50, 255])
rectangle(background, 426, 76, 20, 4, [172, 139, 81, 255])
rectangle(background, 278, 135, 36, 57, [19, 32, 38, 255])
for (const y of [236, 257, 284, 323, 355]) {
  rectangle(background, 326 - Math.floor((y - 236) * 0.06), y, 3 + Math.floor((y - 230) * 0.08), 2 + Math.floor((y - 230) * 0.06), [71, 68, 47, 255])
}

const glyphs = ['111101101101111', '110101110101110', '111100110100111', '111001111001111']

export function syntheticFrame(frame: number): Uint8ClampedArray<ArrayBuffer> {
  const pixels = background.slice()
  const carX = Math.round(335 + Math.sin(frame / 81) * 113)
  const carY = 242 + Math.round(Math.sin(frame / 81) * 12)
  rectangle(pixels, carX + 9, carY - 15, 47, 18, [32, 47, 63, 255])
  rectangle(pixels, carX + 14, carY - 11, 37, 9, [19, 32, 43, 255])
  rectangle(pixels, carX, carY, 66, 23, [46, 61, 74, 255])
  rectangle(pixels, carX + 3, carY + 5, 10, 4, [157, 44, 28, 255])
  rectangle(pixels, carX + 53, carY + 5, 10, 4, [157, 44, 28, 255])
  rectangle(pixels, carX + 22, carY + 9, 21, 9, [139, 129, 96, 255])
  glyphs.forEach((glyph, index) => {
    for (let i = 0; i < glyph.length; i++) {
      if (glyph[i] === '1') rectangle(pixels, carX + 25 + index * 4 + i % 3, carY + 11 + Math.floor(i / 3), 1, 1, [30, 32, 32, 255])
    }
  })
  let seed = (frame + 1) | 0
  for (let i = 0; i < pixels.length; i += 4) {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    const noise = (seed & 15) - ((seed >>> 8) & 15)
    pixels[i] = (pixels[i] ?? 0) + noise
    pixels[i + 1] = (pixels[i + 1] ?? 0) + noise
    pixels[i + 2] = (pixels[i + 2] ?? 0) + noise
  }
  return pixels
}
