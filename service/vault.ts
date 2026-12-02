import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { deflate } from 'node:zlib'
import { integer, isBox, isFilters, isFrame, maxCrop, record, zoomScale, type Box, type Filters, type FrameInfo } from '../contracts/index.ts'
import { upscale } from '../engine/zoom.ts'

export interface RecordingItem {
  id: string
  createdAt: number
  source: string
  durationMs: number
  sizeBytes: number
}

export interface SnapshotItem extends Omit<RecordingItem, 'durationMs'> {
  frame: FrameInfo
  box: Box
  filters: Filters
  scale: number
  framesUsed: number
}

interface SnapshotInput {
  frame: FrameInfo
  source: string
  box: Box
  filters: Filters
  framesUsed: number
  original: Uint8ClampedArray<ArrayBuffer>
  enhanced: Uint8ClampedArray<ArrayBuffer>
}

export interface RecordingStage {
  path: string
  capacity(): number
  commit(metadata: Pick<RecordingItem, 'createdAt' | 'source' | 'durationMs'>): Promise<RecordingItem>
  discard(): Promise<void>
}

export class VaultQuotaError extends Error {
  constructor() { super('Vault storage quota exceeded. Free space in the Vault before recording or saving more.') }
}

const assets = {
  snapshots: { 'raw_crop.png': 'image/png', 'original_preview.png': 'image/png', 'enhanced.png': 'image/png', 'meta.json': 'application/json' },
  recordings: { 'recording.mp4': 'video/mp4', 'meta.json': 'application/json' },
} as const
type Kind = keyof typeof assets
const validId = (id: string) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
const missing = (error: unknown) => record(error) && error.code === 'ENOENT'
const compress = promisify(deflate)

async function fileInfo(path: string) {
  try { return await lstat(path) } catch (error) { if (!missing(error)) throw error }
}

// PNG uses standard CRC-32 over each chunk's type and payload.
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0)
  return i
})

function chunk(type: string, data: Buffer) {
  const result = Buffer.allocUnsafe(data.length + 12)
  result.writeUInt32BE(data.length)
  result.write(type, 4, 'ascii')
  data.copy(result, 8)
  let crc = 0xffffffff
  for (const byte of result.subarray(4, -4)) crc = (crc >>> 8) ^ (crcTable[(crc ^ byte) & 255] ?? 0)
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4)
  return result
}

async function png(pixels: Uint8ClampedArray, width: number, height: number) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6 // RGBA, no palette or color-space conversion.
  const stride = width * 4
  const rows = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) rows.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', await compress(rows)), chunk('IEND', Buffer.alloc(0)),
  ])
}

function validCrop(box: Box, frame: FrameInfo) {
  return box.width <= maxCrop && box.height <= maxCrop
    && box.x + box.width <= frame.width && box.y + box.height <= frame.height
}

export class Vault {
  readonly root: string
  private readonly quotaBytes: number
  private usedBytes = 0
  private initialization: Promise<void> | undefined
  private pending: Promise<unknown> = Promise.resolve()
  private readonly stages = new Set<string>()

  constructor(root: string, quotaBytes = 10 * 1024 ** 3) {
    if (!integer(quotaBytes, 0, Number.MAX_SAFE_INTEGER)) throw new Error('Invalid Vault quota.')
    this.root = resolve(root)
    this.quotaBytes = quotaBytes
  }

  async init(): Promise<void> {
    this.initialization ??= this.makeDirectories().catch(error => {
      this.initialization = undefined
      throw error
    })
    await this.initialization
  }

  private async makeDirectories() {
    for (const dir of [this.root, join(this.root, 'snapshots'), join(this.root, 'recordings')]) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      if (!(await lstat(dir)).isDirectory()) throw new Error('Vault storage must be a real directory.')
    }
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const next = this.pending.then(async () => { await this.init(); return action() })
    this.pending = next.catch(() => {})
    return next
  }

  async list(): Promise<{ snapshots: SnapshotItem[]; recordings: RecordingItem[]; usedBytes: number; quotaBytes: number }> {
    return this.serialize(() => this.inventory())
  }

  private async inventory() {
    const snapshots: SnapshotItem[] = []
    const recordings: RecordingItem[] = []
    let usedBytes = 0
    let activeBytes = 0
    for (const kind of ['snapshots', 'recordings'] as const) {
      const parent = join(this.root, kind)
      for (const item of await readdir(parent, { withFileTypes: true })) {
        if (!item.isDirectory()) continue
        const dir = join(parent, item.name)
        // Include files retained in hidden stages (e.g. after an unclean shutdown) in disk usage.
        if (item.name.startsWith('.') || validId(item.name)) {
          const files = await Promise.all(Object.keys(assets[kind]).map(name => fileInfo(join(dir, name))))
          const sizeBytes = files.reduce((sum, file) => sum + (file?.isFile() ? file.size : 0), 0)
          if (!validId(item.name)) {
            if (this.stages.has(dir)) activeBytes += sizeBytes
            else usedBytes += sizeBytes
            continue
          }
          usedBytes += sizeBytes
          if (files.some(file => !file?.isFile() || file.size === 0)) continue
          let meta: unknown
          try {
            meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'))
          } catch (error) {
            if (error instanceof SyntaxError || missing(error)) continue
            throw error
          }
          if (!record(meta) || meta.id !== item.name || typeof meta.source !== 'string'
            || !integer(meta.createdAt, 0, Number.MAX_SAFE_INTEGER)) continue
          const common = { id: meta.id, source: meta.source, createdAt: meta.createdAt, sizeBytes }
          if (kind === 'snapshots' && isFrame(meta.frame) && isBox(meta.box) && validCrop(meta.box, meta.frame)
            && isFilters(meta.filters) && meta.scale === zoomScale && integer(meta.framesUsed, 1, 8)) {
            snapshots.push({ ...common, frame: meta.frame, box: meta.box, filters: meta.filters, scale: meta.scale, framesUsed: meta.framesUsed })
          } else if (kind === 'recordings' && integer(meta.durationMs, 1, Number.MAX_SAFE_INTEGER)) {
            recordings.push({ ...common, durationMs: meta.durationMs })
          }
        }
      }
    }
    function newest(a: SnapshotItem | RecordingItem, b: SnapshotItem | RecordingItem) {
      return b.createdAt - a.createdAt || b.id.localeCompare(a.id)
    }
    this.usedBytes = usedBytes
    return { snapshots: snapshots.sort(newest), recordings: recordings.sort(newest), usedBytes: usedBytes + activeBytes, quotaBytes: this.quotaBytes }
  }

  private async stage(kind: Kind) {
    const dir = await mkdtemp(join(this.root, kind, '.pending-'))
    this.stages.add(dir)
    return dir
  }

  private async discard(dir: string) {
    try { await rm(dir, { recursive: true, force: true }) } finally { this.stages.delete(dir) }
  }

  private async publish<T extends SnapshotItem | RecordingItem>(kind: Kind, dir: string, item: T, assetBytes: number, otherBytes: number): Promise<T> {
    let json: string
    let total = assetBytes
    // Include meta.json itself in the recorded size, even when an extra digit is needed.
    do {
      item.sizeBytes = total
      json = `${JSON.stringify(item)}\n`
      total = assetBytes + Buffer.byteLength(json)
    } while (item.sizeBytes !== total)
    if (total > this.quotaBytes - otherBytes) throw new VaultQuotaError()
    await writeFile(join(dir, 'meta.json'), json, { flag: 'wx' })
    await rename(dir, join(this.root, kind, item.id))
    this.usedBytes += total
    return item
  }

  async savePair(input: SnapshotInput): Promise<SnapshotItem> {
    const { frame, box, filters, source, framesUsed, original, enhanced } = input
    if (!isFrame(frame) || !isBox(box) || !validCrop(box, frame) || !isFilters(filters)
      || !integer(framesUsed, 1, 8) || typeof source !== 'string'
      || original.length !== box.width * box.height * 4 || enhanced.length !== original.length * zoomScale ** 2) {
      throw new Error('Invalid snapshot bundle.')
    }
    const item: SnapshotItem = {
      id: randomUUID(), createdAt: Date.now(), source,
      frame: { frame: frame.frame, generation: frame.generation, capturedAt: frame.capturedAt, width: frame.width, height: frame.height },
      box: { ...box }, filters: { ...filters }, scale: zoomScale, framesUsed, sizeBytes: 0,
    }
    const { width, height } = box
    return this.serialize(async () => {
      if ((await this.inventory()).usedBytes >= this.quotaBytes) throw new VaultQuotaError()
      const preview = upscale(original, width, height)
      const files = [
        ['raw_crop.png', await png(original, width, height)],
        ['original_preview.png', await png(preview, width * zoomScale, height * zoomScale)],
        ['enhanced.png', await png(enhanced, width * zoomScale, height * zoomScale)],
      ] as const
      const size = files.reduce((sum, [, data]) => sum + data.length, 0)
      const otherBytes = (await this.inventory()).usedBytes
      if (size >= this.quotaBytes - otherBytes) throw new VaultQuotaError()
      const dir = await this.stage('snapshots')
      try {
        for (const [name, data] of files) await writeFile(join(dir, name), data, { flag: 'wx' })
        return await this.publish('snapshots', dir, item, size, otherBytes)
      } finally {
        await this.discard(dir)
      }
    })
  }

  // The recorder owns this hidden directory until it has closed the MP4 writer.
  async prepareRecording(): Promise<RecordingStage> {
    return this.serialize(async () => {
      const used = (await this.inventory()).usedBytes
      const capacity = () => Math.max(0, this.quotaBytes - this.usedBytes)
      if (used >= this.quotaBytes || this.stages.size > 0) throw new VaultQuotaError()
      const dir = await this.stage('recordings')
      const path = join(dir, 'recording.mp4')
      return {
        path, capacity,
        commit: metadata => this.serialize(async () => {
          if (!this.stages.has(dir)) throw new Error('Recording stage was discarded.')
          const info = await fileInfo(path)
          if (!info?.isFile() || !info.size) throw new Error('Encoder did not produce an MP4.')
          const { usedBytes } = await this.inventory()
          const item = await this.publish('recordings', dir, { ...metadata, id: randomUUID(), sizeBytes: 0 }, info.size, usedBytes - info.size)
          this.stages.delete(dir)
          return item
        }),
        discard: () => this.serialize(() => this.discard(dir)),
      }
    })
  }

  async remove(kind: Kind, id: string): Promise<boolean> {
    if (!Object.hasOwn(assets, kind) || !validId(id)) return false
    return this.serialize(async () => {
      const dir = join(this.root, kind, id)
      if (!(await fileInfo(dir))?.isDirectory()) return false
      const hidden = join(this.root, kind, `.deleted-${randomUUID()}`)
      await rename(dir, hidden)
      await rm(hidden, { recursive: true })
      await this.inventory()
      return true
    })
  }

  async asset(kind: Kind, id: string, name: string): Promise<{ path: string; mime: string } | undefined> {
    if (!Object.hasOwn(assets, kind) || !validId(id)) return
    const names: Readonly<Record<string, string>> = assets[kind]
    if (!Object.hasOwn(names, name)) return
    const mime = names[name]
    if (mime === undefined) return
    await this.init()
    const dir = join(this.root, kind, id)
    if (!(await fileInfo(dir))?.isDirectory()) return
    const path = join(dir, name)
    if ((await fileInfo(path))?.isFile()) return { path, mime }
  }
}