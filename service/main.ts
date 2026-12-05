import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Worker } from 'node:worker_threads'
import { bounded, defaults, isBox, isFilters, isKey, isToken, record, sameFrame, sourceLabel, zoomScale, type Box, type Filters, type FrameInfo } from '../contracts/index.ts'
import { count, label, type ProductHealth, type SourceState } from '../contracts/product.ts'
import { FrameRing, LiveQueue, isRawFrame, type Frame } from '../engine/frames.ts'
import { clampBox } from '../engine/geometry.ts'
import { Recorder } from './recorder.ts'
import { listCameras, mediaAvailable, openSource, type SourceHandle, type SourceSpec } from './source.ts'
import { Vault } from './vault.ts'

class Fault extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
function fault(status: number, message: string): never { throw new Fault(status, message) }
function describe(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message.slice(0, 512) : fallback
}

const root = process.env.FRAMESHIFT_DATA_DIR || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'frameshift')
const vault = new Vault(root)
await vault.init()
const uploadRoot = join(vault.root, 'uploads')
await mkdir(uploadRoot, { recursive: true, mode: 0o700 })
let uploadSession: string | undefined
const recorder = new Recorder(vault)
const live = new Worker(new URL('./worker.js', import.meta.url), { workerData: { kind: 'live' } })
const crop = new Worker(new URL('./worker.js', import.meta.url), { workerData: { kind: 'zoom' } })
const ring = new FrameRing()
const queue = new LiveQueue()
let generation = randomUUID()
let spec: SourceSpec = { kind: 'synthetic' }
let source = sourceLabel
let sourceState: SourceState = 'starting'
let sourceError: string | undefined
let sourceHandle: SourceHandle | undefined
let sourceBusy = false
let shuttingDown = false
let liveFailed = false
let cropFailed = false
let filters = defaults
let original = false
let revision = 0
let preview: { raw: Frame; enhanced: Frame; revision: number } | undefined
const delivered: Frame[] = []
const pins = new Map<string, { frame: Frame; neighbors: Frame[]; source: string; expires: number }>()
type Pair = { frame: FrameInfo; source: string; box: Box; filters: Filters; framesUsed: number; original: Uint8ClampedArray<ArrayBuffer>; enhanced: Uint8ClampedArray<ArrayBuffer> }
const results = new Map<string, { value: Pair; expires: number }>()
let zoomBusy = false
let uploading = false
const port = Number(process.env.PORT ?? '8000')

function trim<T extends { expires: number }>(map: Map<string, T>, max: number) {
  const now = Date.now()
  for (const [id, value] of map) if (value.expires <= now) map.delete(id)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (!oldest) break
    map.delete(oldest)
  }
}
const cleanupTimer = setInterval(() => { trim(pins, 3); trim(results, 3) }, 10_000).unref()

function health(): Omit<ProductHealth, 'kind'> & { kind: SourceSpec['kind'] } {
  const state = liveFailed ? 'disconnected' : sourceState
  return { connected: Boolean(preview) && (state === 'live' || state === 'paused'), source, generation, kind: spec.kind,
    sourceState: state, ...(sourceError ? { sourceError } : {}), buffer: ring.size, recorder: recorder.state, filters, original }
}

function pump() {
  if (liveFailed || shuttingDown) return
  const frame = queue.take()
  if (frame) live.postMessage({ frame, filters, revision })
}
function ingest(frame: Frame) {
  if (frame.generation !== generation || sourceState === 'disconnected' || shuttingDown) return
  ring.add(frame)
  queue.offer(frame)
  pump()
}
live.on('message', (message: unknown) => {
  const raw = queue.complete()
  if (raw && record(message) && isRawFrame(message.frame) && count(message.revision) && sameFrame(raw, message.frame)) {
    if (!preview || message.frame.frame >= preview.raw.frame) preview = { raw, enhanced: message.frame, revision: message.revision }
    if (sourceState === 'live') recorder.push(message.frame)
  }
  pump()
})
function markLiveFailed() {
  if (shuttingDown) return
  liveFailed = true
  sourceError = 'Live processing stopped. Restart FrameShift to recover.'
  if (isRecording()) void recorder.stop().catch(() => {})
}
live.on('error', markLiveFailed)
live.on('exit', markLiveFailed)
crop.on('error', () => { cropFailed = true })
crop.on('exit', () => { cropFailed = true })

function isRecording() {
  return recorder.state.phase === 'starting' || recorder.state.phase === 'recording' || recorder.state.phase === 'finalizing'
}

async function switchSource(next: SourceSpec) {
  if (sourceBusy) fault(409, 'Another source change is in progress.')
  if (isRecording()) fault(409, 'Stop the recording before changing sources.')
  sourceBusy = true
  const nextGeneration = randomUUID()
  let staged: Frame | undefined
  let ended: string | undefined
  let committed = false
  try {
    const handle = await openSource(next, nextGeneration, frame => {
      if (committed) ingest(frame)
      else staged = frame
    }, message => {
      ended = message
      if (generation !== nextGeneration || shuttingDown) return
      sourceState = 'disconnected'
      sourceError = message.slice(0, 512) || 'The source stopped.'
      if (isRecording()) void recorder.stop().catch(() => {})
    })
    if (!staged || ended || shuttingDown) {
      await handle.stop()
      fault(503, 'The source ended before it was ready.')
    }
    const old = sourceHandle
    sourceHandle = handle
    spec = next
    source = next.kind === 'synthetic' ? sourceLabel : next.label
    generation = nextGeneration
    sourceState = 'live'
    sourceError = undefined
    ring.clear()
    queue.reset(generation)
    pins.clear()
    preview = undefined
    delivered.length = 0
    committed = true
    ingest(staged)
    if (old) void old.stop().catch(() => {})
  } catch (error) {
    const message = error instanceof Fault || next.kind !== 'network' ? describe(error, 'Could not open the source.') : 'Could not open the network stream. Check the address, credentials, and connectivity.'
    if (sourceState === 'starting') { sourceState = 'disconnected'; sourceError = message }
    throw new Fault(503, message)
  } finally {
    sourceBusy = false
  }
}

function metadata(frame: Frame): FrameInfo {
  return { generation: frame.generation, frame: frame.frame, capturedAt: frame.capturedAt, width: frame.width, height: frame.height }
}
function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(data))
}
function binary(response: ServerResponse, data: unknown, ...parts: Uint8ClampedArray<ArrayBuffer>[]) {
  response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-FrameShift': JSON.stringify(data),
    'Content-Length': parts.reduce((total, part) => total + part.byteLength, 0) })
  for (const part of parts) response.write(Buffer.from(part.buffer, part.byteOffset, part.byteLength))
  response.end()
}
async function body(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') fault(415, 'Expected JSON.')
  let length = 0
  const parts: Buffer[] = []
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(part)) fault(400, 'Invalid payload.')
    length += part.length
    if (length > 8192) { request.resume(); fault(413, 'Request is too large.') }
    parts.push(part)
  }
  try { const result: unknown = JSON.parse(Buffer.concat(parts).toString()); return result }
  catch { return fault(400, 'Invalid JSON.') }
}

const maxUpload = 512 * 1024 * 1024
const formats = /\.(mp4|m4v|mov|mkv|webm|avi)$/i
const uploadedIds = new Map<string, { path: string; label: string }>()
async function upload(request: IncomingMessage) {
  if (uploading) fault(409, 'Another file is being uploaded.')
  if (!await mediaAvailable()) fault(503, 'FFmpeg is required to open video files.')
  if (uploading) fault(409, 'Another file is being uploaded.')
  if (request.headers['content-type'] !== 'application/octet-stream') fault(415, 'Expected a video file.')
  const header = request.headers['x-filename']
  if (typeof header !== 'string' || header.length > 1024) fault(400, 'Invalid filename.')
  let name: string
  try { name = decodeURIComponent(header) } catch { return fault(400, 'Invalid filename.') }
  const extension = formats.exec(name)?.[0]?.toLowerCase()
  if (!extension || !label(name) || /[\x00-\x1f/\\]/.test(name)) fault(400, 'Choose an MP4, MOV, M4V, MKV, WebM, or AVI file.')
  if (uploadedIds.size >= 8) fault(409, 'This session has reached its eight-file import limit. Restart FrameShift to clear it.')
  const declared = Number(request.headers['content-length'])
  if (!Number.isSafeInteger(declared) || declared <= 0 || declared > maxUpload) fault(413, 'Choose a non-empty file up to 512 MiB.')
  uploading = true
  const id = randomUUID()
  let partial: string | undefined
  try {
    uploadSession ??= await mkdtemp(join(uploadRoot, 'session-'))
    const path = join(uploadSession, id + extension)
    partial = path + '.part'
    let written = 0
    await pipeline(request, async function* (chunks: AsyncIterable<unknown>) {
      for await (const chunk of chunks) {
        if (!Buffer.isBuffer(chunk)) fault(400, 'Invalid file body.')
        written += chunk.length
        if (written > declared || written > maxUpload) fault(413, 'The file exceeded its declared size.')
        yield chunk
      }
    }, createWriteStream(partial, { flags: 'wx', mode: 0o600 }))
    if (written !== declared) fault(400, 'The upload was incomplete.')
    await rename(partial, path)
    uploadedIds.set(id, { path, label: name })
    return { id, label: name }
  } finally {
    uploading = false
    if (partial) await rm(partial, { force: true }).catch(() => {})
  }
}

async function connect(value: unknown): Promise<SourceSpec> {
  if (!record(value)) fault(400, 'Choose a valid source.')
  if (value.kind === 'synthetic') return { kind: 'synthetic' }
  if (!label(value.target)) fault(400, 'Choose a valid source address or file.')
  if (value.kind === 'file' && typeof value.loop === 'boolean') {
    const file = uploadedIds.get(value.target)
    if (!file) fault(404, 'Choose a file for this session first.')
    return { kind: 'file', ...file, loop: value.loop }
  }
  if (value.kind === 'usb') {
    const device = (await listCameras()).find(camera => camera.id === value.target)
    if (!device) fault(404, 'The selected camera is not available.')
    return { kind: 'usb', device: device.id, label: device.label }
  }
  if (value.kind === 'network') {
    let url: URL
    try { url = new URL(value.target) } catch { return fault(400, 'Enter a valid RTSP, HTTP, or HTTPS stream URL.') }
    if (!['rtsp:', 'http:', 'https:'].includes(url.protocol) || !url.hostname || url.hash) fault(400, 'Enter a valid RTSP, HTTP, or HTTPS stream URL.')
    return { kind: 'network', url: url.href, label: `${url.protocol === 'rtsp:' ? 'RTSP' : 'Network'} · ${url.host}` }
  }
  return fault(400, 'Choose a supported source type.')
}

async function zoomRequest(request: IncomingMessage, response: ServerResponse) {
  const value = await body(request)
  if (!record(value) || !isToken(value.token) || !isKey(value.key) || !isBox(value.box)
    || (value.mode !== undefined && value.mode !== 'single' && value.mode !== 'multi')) fault(400, 'Invalid detail selection.')
  const pin = pins.get(value.token)
  if (!pin || pin.expires <= Date.now() || !sameFrame(pin.frame, value.key) || pin.frame.generation !== generation) fault(409, 'That frame expired. Select a fresh frame.')
  if (cropFailed || zoomBusy) fault(503, 'Detail processing is busy or unavailable. Try again.')
  const box = clampBox(value.box, pin.frame.width, pin.frame.height)
  const settings = { ...filters }
  const pixels = box.width * box.height * 4
  const jobId = randomUUID()
  zoomBusy = true
  try {
    const result = await new Promise<unknown>((resolve, reject) => {
      function cleanup() { clearTimeout(timer); crop.off('message', done); crop.off('exit', exit) }
      function done(message: unknown) { cleanup(); resolve(message) }
      function exit() { cleanup(); reject(new Fault(503, 'Detail processing stopped.')) }
      const timer = setTimeout(() => { cleanup(); cropFailed = true; void crop.terminate(); reject(new Fault(503, 'Detail processing timed out.')) }, 8000)
      crop.once('message', done)
      crop.once('exit', exit)
      crop.postMessage({ jobId, frame: pin.frame, neighbors: value.mode === 'single' ? [] : pin.neighbors, box, filters: settings })
    })
    if (generation !== pin.frame.generation) fault(409, 'The source changed. Select a fresh frame.')
    if (!record(result) || result.jobId !== jobId || !bounded(result.framesUsed, 1, 8) || !Number.isInteger(result.framesUsed)
      || !image(result.raw, pixels) || !image(result.original, pixels * zoomScale ** 2) || !image(result.enhanced, pixels * zoomScale ** 2)) fault(503, 'Invalid detail processing result.')
    const frame = metadata(pin.frame)
    const resultId = randomUUID()
    results.set(resultId, { expires: Date.now() + 600_000, value: { frame, source: pin.source, box, filters: settings, framesUsed: result.framesUsed, original: result.raw, enhanced: result.enhanced } })
    trim(results, 3)
    binary(response, { ...frame, box, scale: zoomScale, framesUsed: result.framesUsed, resultId }, result.original, result.enhanced)
  } finally { zoomBusy = false }
}
function image(value: unknown, bytes: number): value is Uint8ClampedArray<ArrayBuffer> {
  return value instanceof Uint8ClampedArray && value.buffer instanceof ArrayBuffer && value.byteLength === bytes
}

async function serveAsset(request: IncomingMessage, response: ServerResponse, asset: { path: string; mime: string }, download: boolean, name: string) {
  const file = await stat(asset.path)
  if (!file.isFile()) fault(404, 'Saved media is not available.')
  const headers: Record<string, string | number> = { 'Content-Type': asset.mime, 'Accept-Ranges': 'bytes' }
  if (download) headers['Content-Disposition'] = `attachment; filename="${name}"`
  const raw = request.headers.range
  let start = 0
  let end = file.size - 1
  if (raw !== undefined) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(raw)
    if (match?.[1]) { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), end) : end }
    else if (match?.[2] && Number(match[2]) > 0) start = Math.max(0, file.size - Number(match[2]))
    else start = -1
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= file.size) {
      response.writeHead(416, { 'Content-Range': `bytes */${file.size}` }); return void response.end()
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${file.size}`
  }
  headers['Content-Length'] = Math.max(0, end - start + 1)
  response.writeHead(raw === undefined ? 200 : 206, headers)
  if (request.method === 'HEAD' || !file.size) return void response.end()
  await pipeline(createReadStream(asset.path, { start, end }), response)
}

const uiRoot = new URL('../../ui/dist/', import.meta.url)
const mime: Record<string, string> = { js: 'text/javascript', css: 'text/css', html: 'text/html' }
async function route(request: IncomingMessage, response: ServerResponse) {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'no-referrer')
  const host = request.headers.host
  if (!host || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) fault(403, 'Loopback host required.')
  if (request.headers.origin && request.headers.origin !== `http://${host}`) fault(403, 'Invalid origin.')
  if (request.headers['sec-fetch-site'] === 'cross-site') fault(403, 'Cross-site requests are not allowed.')
  const [path, query] = (request.url ?? '/').split('?', 2)
  const method = request.method
  if (method !== 'GET' && method !== 'HEAD' && request.headers['x-frameshift-request'] !== '1') fault(403, 'FrameShift request header required.')

  if (method === 'GET' && path === '/api/health') return json(response, 200, health())
  if (method === 'GET' && path === '/api/preview') {
    if (liveFailed || sourceState === 'disconnected') fault(503, sourceError ?? 'The source is disconnected.')
    if (!preview) { response.writeHead(204); return void response.end() }
    if (delivered.at(-1)?.frame !== preview.raw.frame) {
      delivered.push(preview.raw)
      if (delivered.length > 8) delivered.shift()
    }
    const frame = original ? preview.raw : preview.enhanced
    return binary(response, { ...metadata(frame), paintedAt: Date.now(), original, revision: preview.revision }, frame.pixels)
  }
  if (method === 'PATCH' && path === '/api/filters') {
    const value = await body(request)
    if (!record(value) || !isFilters(value.filters) || typeof value.original !== 'boolean') fault(400, 'Invalid adjustment settings.')
    filters = { ...value.filters }; original = value.original; revision++
    const frame = ring.latest()
    if (sourceState === 'paused' && frame) { queue.offer(frame); pump() }
    return json(response, 200, { filters, original, revision })
  }
  if (method === 'GET' && path === '/api/sources/devices') {
    const available = await mediaAvailable()
    return json(response, 200, { mediaAvailable: available, cameras: available ? await listCameras() : [] })
  }
  if (method === 'POST' && path === '/api/sources/upload') return json(response, 201, await upload(request))
  if (method === 'POST' && path === '/api/sources/connect') {
    await switchSource(await connect(await body(request)))
    return json(response, 200, health())
  }
  if (method === 'POST' && path === '/api/sources/playback') {
    const value = await body(request)
    if (!record(value)) fault(400, 'Invalid playback action.')
    if (spec.kind !== 'file' || !sourceHandle || sourceBusy || isRecording()) fault(409, 'File playback controls are unavailable while switching or recording.')
    if (value.action === 'pause' && sourceState === 'live' && sourceHandle.pause) { sourceHandle.pause(); sourceState = 'paused' }
    else if (value.action === 'resume' && sourceState === 'paused' && sourceHandle.resume) { sourceHandle.resume(); sourceState = 'live' }
    else if (value.action === 'seek' && bounded(value.seconds, 0, 86_400)) await switchSource({ ...spec, seek: value.seconds })
    else fault(400, 'That playback action is not available.')
    return json(response, 200, health())
  }
  if (method === 'POST' && path === '/api/pin') {
    const key = await body(request)
    if (!isKey(key)) fault(400, 'Invalid frame identity.')
    const frame = ring.find(key) ?? delivered.find(item => sameFrame(item, key))
    if (!frame || frame.generation !== generation) fault(409, 'That frame expired. Select a fresh frame.')
    const token = randomUUID()
    pins.set(token, { frame, source, neighbors: ring.through(key), expires: Date.now() + 120_000 })
    trim(pins, 3)
    return json(response, 200, { token })
  }
  if (method === 'POST' && path === '/api/zoom/enhance') return zoomRequest(request, response)
  if (method === 'POST' && path === '/api/snapshots/save') {
    const value = await body(request)
    if (!record(value) || !isToken(value.resultId)) fault(400, 'Choose a valid comparison.')
    const result = results.get(value.resultId)
    if (!result || result.expires <= Date.now()) fault(409, 'This comparison expired. Inspect the detail again before saving.')
    try { return json(response, 201, await vault.savePair(result.value)) }
    catch (error) { return fault(507, describe(error, 'The pair could not be saved. Check local storage.')) }
  }
  if (method === 'POST' && path === '/api/recording/start') {
    await body(request)
    if (!await mediaAvailable()) fault(503, 'FFmpeg is required for recording.')
    if (!preview || sourceState !== 'live' || sourceBusy || liveFailed || isRecording()) fault(409, 'A ready live source is required; finish any current recording first.')
    recorder.start(preview.enhanced, source)
    return json(response, 202, recorder.state)
  }
  if (method === 'POST' && path === '/api/recording/stop') {
    await body(request)
    await recorder.stop()
    return json(response, 200, recorder.state)
  }
  if (method === 'GET' && path === '/api/vault') return json(response, 200, await vault.list())
  const item = /^\/api\/vault\/(snapshots|recordings)\/([a-f0-9-]{36})(?:\/([a-z0-9_.]+))?$/.exec(path ?? '')
  if (item && (item[1] === 'snapshots' || item[1] === 'recordings') && isToken(item[2])) {
    const [, kind, id, name] = item
    if (method === 'DELETE' && !name) {
      if (!await vault.remove(kind, id)) fault(404, 'This item is no longer in the Vault.')
      response.writeHead(204); return void response.end()
    }
    if ((method === 'GET' || method === 'HEAD') && name) {
      const asset = await vault.asset(kind, id, name)
      if (!asset) fault(404, 'Saved media is not available.')
      return serveAsset(request, response, asset, new URLSearchParams(query).has('download'), name)
    }
  }
  if (method === 'GET' && (path === '/' || path && /^\/assets\/[\w.-]+\.(js|css)$/.test(path))) {
    const file = path === '/' ? 'index.html' : path.slice(1)
    const extension = file.split('.').at(-1) ?? ''
    let data: Buffer
    try { data = await readFile(new URL(file, uiRoot)) }
    catch { return fault(404, 'UI build missing. Run pnpm build.') }
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; frame-ancestors 'none'; object-src 'none'")
    response.writeHead(200, { 'Content-Type': mime[extension] ?? 'application/octet-stream' })
    return void response.end(data)
  }
  return fault(404, 'Route unavailable.')
}

const server = createServer({ requestTimeout: 120_000 }, (request, response) => {
  void route(request, response).catch((error: unknown) => {
    if (response.headersSent) { response.destroy(); return }
    if (error instanceof Fault) json(response, error.status, { error: error.message })
    else { console.error(error); json(response, 500, { error: 'FrameShift could not complete this request.' }) }
  })
})
server.listen(port, '127.0.0.1', () => console.log(`FrameShift listening on http://127.0.0.1:${port}`))
void switchSource({ kind: 'synthetic' }).catch(() => {})

async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  server.close()
  server.closeAllConnections()
  clearInterval(cleanupTimer)
  await Promise.allSettled([recorder.stop(), sourceHandle?.stop(), live.terminate(), crop.terminate()])
  if (uploadSession) await rm(uploadSession, { recursive: true, force: true }).catch(() => {})
}
process.once('SIGINT', () => void shutdown())
process.once('SIGTERM', () => void shutdown())