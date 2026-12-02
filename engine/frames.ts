import { record, isFrame, sameFrame, type FrameInfo, type FrameKey } from '../contracts/index.ts'

export interface Frame extends FrameInfo { pixels: Uint8ClampedArray<ArrayBuffer> }

export class FrameRing {
  private frames: Frame[] = []

  add(frame: Frame): void {
    if (frame.generation !== this.latest()?.generation) this.frames = []
    this.frames.push(frame)
    if (this.frames.length > 8) this.frames.shift()
  }

  latest(): Frame | undefined {
    return this.frames.at(-1)
  }

  find(key: FrameKey): Frame | undefined {
    return this.frames.find(frame => sameFrame(frame, key))
  }

  through(key: FrameKey): Frame[] {
    return this.frames.filter(frame => frame.generation === key.generation && frame.frame <= key.frame)
  }

  clear(): void {
    this.frames = []
  }

  get size(): number {
    return this.frames.length
  }
}

// One job in flight and one replaceable pending frame. A source transition
// clears pending work but keeps the physical worker slot occupied until reply.
export class LiveQueue {
  private generation: string | undefined
  private pending: Frame | undefined
  private active: Frame | undefined

  reset(generation: string): void {
    this.generation = generation
    this.pending = undefined
  }

  offer(frame: Frame): void {
    if (frame.generation !== this.generation || (this.pending && this.pending.frame > frame.frame)) return
    this.pending = frame
  }

  take(): Frame | undefined {
    if (this.active || !this.pending) return
    this.active = this.pending
    this.pending = undefined
    return this.active
  }

  complete(): Frame | undefined {
    const frame = this.active
    this.active = undefined
    if (frame?.generation === this.generation) return frame
    return undefined
  }
}

export function isRawFrame(value: unknown): value is Frame {
  return record(value) && value.pixels instanceof Uint8ClampedArray && value.pixels.buffer instanceof ArrayBuffer
    && isFrame(value) && value.pixels.length === value.width * value.height * 4
}
