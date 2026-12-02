import { maxCrop, type Box } from '../contracts/index.ts'

export interface Point { x: number; y: number }

export function fit(width: number, height: number, sourceWidth: number, sourceHeight: number): Box {
  const scale = Math.min(width / sourceWidth, height / sourceHeight)
  const w = sourceWidth * scale
  const h = sourceHeight * scale
  return { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h }
}

export function sourcePoint(point: Point, image: Box, width: number, height: number): Point {
  return {
    x: Math.min(width, Math.max(0, (point.x - image.x) * width / image.width)),
    y: Math.min(height, Math.max(0, (point.y - image.y) * height / image.height)),
  }
}

export function clampBox(box: Box, width: number, height: number): Box {
  const x = Math.min(width - 1, Math.max(0, Math.floor(box.x)))
  const y = Math.min(height - 1, Math.max(0, Math.floor(box.y)))
  return {
    x, y,
    width: Math.max(1, Math.min(maxCrop, width - x, Math.floor(box.width))),
    height: Math.max(1, Math.min(maxCrop, height - y, Math.floor(box.height))),
  }
}

export function dragBox(a: Point, b: Point, width: number, height: number): Box {
  const x = Math.floor(Math.min(a.x, b.x))
  const y = Math.floor(Math.min(a.y, b.y))
  return clampBox({
    x, y, width: Math.ceil(Math.max(a.x, b.x)) - x, height: Math.ceil(Math.max(a.y, b.y)) - y,
  }, width, height)
}
