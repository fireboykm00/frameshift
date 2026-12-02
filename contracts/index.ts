export interface FrameKey {
  generation: string
  frame: number
}

export interface FrameInfo extends FrameKey {
  width: number
  height: number
  capturedAt: number
}

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

export interface Filters {
  denoise: number
  brightness: number
  contrast: number
}

export const defaults: Filters = { denoise: 0.35, brightness: 1.35, contrast: 1.5 }
export const sourceLabel = 'Synthetic Night Demo'
export const zoomScale = 4
export const maxCrop = 320

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function bounded(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

export function integer(value: unknown, min: number, max: number): value is number {
  return bounded(value, min, max) && Number.isSafeInteger(value)
}

export function isKey(value: unknown): value is FrameKey {
  return record(value) && typeof value.generation === 'string'
    && isToken(value.generation) && integer(value.frame, 1, Number.MAX_SAFE_INTEGER)
}

export function isFrame(value: unknown): value is FrameInfo {
  return record(value) && integer(value.width, 1, 4096) && integer(value.height, 1, 2160)
    && integer(value.capturedAt, 0, Number.MAX_SAFE_INTEGER) && isKey(value)
}

export function isBox(value: unknown): value is Box {
  return record(value) && integer(value.x, 0, 4095) && integer(value.y, 0, 2159)
    && integer(value.width, 1, 4096) && integer(value.height, 1, 2160)
}

export function isFilters(value: unknown): value is Filters {
  return record(value) && bounded(value.denoise, 0, 1)
    && bounded(value.brightness, 0.5, 2.2) && bounded(value.contrast, 0, 4)
}

export function sameFrame(a: FrameKey, b: FrameKey): boolean {
  return a.generation === b.generation && a.frame === b.frame
}

export function isToken(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value)
}
