import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer as httpServer } from 'node:http'
import { createServer } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { inflateSync } from 'node:zlib'
import { isFrame, isToken, record, zoomScale } from '../contracts/index.ts'
import { isHealth, isSnapshotItem, isVaultList, type ProductHealth } from '../contracts/product.ts'
import { demoWidth, syntheticFrame } from '../engine/synthetic.ts'
import { rawCrop, upscale } from '../engine/zoom.ts'

const temp = await mkdtemp(join(tmpdir(), 'frameshift-integration-'))
const reservation = createServer()
reservation.listen(0, '127.0.0.1')
await once(reservation, 'listening')
const address = reservation.address()
assert.ok(address && typeof address === 'object')
const port = address.port
await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()))
const host = `http://127.0.0.1:${port}`
const ffmpeg = process.env.FRAMESHIFT_FFMPEG || 'ffmpeg'
let service: ChildProcess | undefined
let stderr = ''
const mutation = { 'X-FrameShift-Request': '1' }
const upstream = httpServer()
const call = (path: string, data: unknown, method = 'POST') => fetch(host + path, {
  method, headers: { ...mutation, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
})
async function ready(predicate: (value: Awaited<ReturnType<typeof health>>) => boolean = value => value.connected) {
  for (let i = 0; i < 150; i++) {
    const value = await health().catch(() => undefined)
    if (value && predicate(value)) return value
    await delay(70)
  }
  throw new Error('Service state did not settle. ' + stderr)
}
async function health() {
  const value: unknown = await (await fetch(host + '/api/health')).json()
  // The legacy engine harness still feeds a deterministic fixture into this API.
  if (record(value) && value.kind === 'synthetic' && isHealth({ ...value, kind: 'file' })) {
    return { ...value, kind: 'synthetic' } as Omit<ProductHealth, 'kind'> & { kind: 'synthetic' }
  }
  assert.ok(isHealth(value))
  return value
}
function start() {
  service = spawn(process.execPath, ['dist/service/main.js'], {
    env: { ...process.env, PORT: String(port), FRAMESHIFT_DATA_DIR: join(temp, 'data') }, stdio: ['ignore', 'ignore', 'pipe'],
  })
  service.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
}
async function stop() {
  if (!service || service.exitCode !== null || service.signalCode !== null) return
  const proc = service
  const exit = once(proc, 'exit')
  const force = setTimeout(() => proc.kill('SIGKILL'), 8000).unref()
  proc.kill()
  try { await exit } finally { clearTimeout(force) }
}
async function success(response: Response) { assert.ok(response.ok, `HTTP ${response.status}: ${await response.clone().text()}`); return response }
function pngPixels(bytes: Buffer) {
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  const chunks: Buffer[] = []
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset)
    if (bytes.toString('ascii', offset + 4, offset + 8) === 'IDAT') chunks.push(bytes.subarray(offset + 8, offset + 8 + size))
    offset += 12 + size
  }
  const rows = inflateSync(Buffer.concat(chunks))
  const stride = width * 4
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1)
    assert.equal(rows[start], 0)
    rows.copy(pixels, y * stride, start + 1, start + 1 + stride)
  }
  return { width, height, pixels }
}

try {
  const fixture = join(temp, 'fixture.mp4')
  const built = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=4:size=320x180:rate=25', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fixture], { encoding: 'utf8' })
  assert.equal(built.status, 0, `FFmpeg fixture creation failed; install FFmpeg with libx264. ${built.stderr}`)
  start()
  const initial = await ready()
  assert.equal(initial.kind, 'synthetic')
  assert.equal((await fetch(host + '/api/recording/start', { method: 'POST', body: '{}' })).status, 403)
  assert.equal((await fetch(host + '/api/health', { headers: { Origin: 'http://elsewhere.invalid' } })).status, 403)
  const preview = await success(await fetch(host + '/api/preview'))
  const frameValue: unknown = JSON.parse(preview.headers.get('x-frameshift') ?? 'null')
  assert.ok(isFrame(frameValue))
  const key = { generation: frameValue.generation, frame: frameValue.frame }
  await preview.arrayBuffer()
  const pinned: unknown = await (await success(await call('/api/pin', key))).json()
  assert.ok(record(pinned) && isToken(pinned.token))
  const box = { x: 48, y: 62, width: 60, height: 45 }
  const zoom = await success(await call('/api/zoom/enhance', { key, token: pinned.token, box, mode: 'single' }))
  const zoomMeta: unknown = JSON.parse(zoom.headers.get('x-frameshift') ?? 'null')
  assert.ok(record(zoomMeta) && isToken(zoomMeta.resultId) && zoomMeta.frame === key.frame)
  const reviewed = Buffer.from(await zoom.arrayBuffer())
  const raw = rawCrop({ ...frameValue, pixels: syntheticFrame(frameValue.frame) }, box)
  const baseline = Buffer.from(upscale(raw, box.width, box.height))
  assert.deepEqual(reviewed.subarray(0, baseline.length), baseline)
  const snapshot: unknown = await (await success(await call('/api/snapshots/save', { resultId: zoomMeta.resultId }))).json()
  assert.ok(isSnapshotItem(snapshot))
  const base = `/api/vault/snapshots/${snapshot.id}/`
  const rawPNG = pngPixels(Buffer.from(await (await success(await fetch(host + base + 'raw_crop.png'))).arrayBuffer()))
  const enhancedPNG = pngPixels(Buffer.from(await (await success(await fetch(host + base + 'enhanced.png'))).arrayBuffer()))
  assert.equal(rawPNG.width, box.width)
  assert.equal(enhancedPNG.width, box.width * zoomScale)
  assert.deepEqual(rawPNG.pixels, Buffer.from(raw))
  assert.deepEqual(enhancedPNG.pixels, reviewed.subarray(baseline.length))
  const imported: unknown = await (await success(await fetch(host + '/api/sources/upload', {
    method: 'POST', headers: { ...mutation, 'Content-Type': 'application/octet-stream', 'X-Filename': 'fixture.mp4' }, body: await readFile(fixture),
  }))).json()
  assert.ok(record(imported) && isToken(imported.id))
  await success(await call('/api/sources/connect', { kind: 'file', target: imported.id, loop: true }))
  const file = await ready(value => value.connected && value.kind === 'file')
  assert.notEqual(file.generation, initial.generation)
  assert.equal((await call('/api/zoom/enhance', { key, token: pinned.token, box })).status, 409)
  const live = await success(await fetch(host + '/api/preview'))
  const fileInfo: unknown = JSON.parse(live.headers.get('x-frameshift') ?? 'null')
  assert.ok(isFrame(fileInfo) && fileInfo.generation === file.generation)
  assert.equal((await live.arrayBuffer()).byteLength, demoWidth * fileInfo.height * 4)
  await success(await call('/api/sources/playback', { action: 'pause' }))
  assert.equal((await health()).sourceState, 'paused')
  await success(await call('/api/sources/playback', { action: 'resume' }))
  assert.equal((await health()).sourceState, 'live')
  await success(await call('/api/sources/playback', { action: 'seek', seconds: 1 }))
  const sought = await ready(value => value.connected && value.kind === 'file')
  assert.notEqual(sought.generation, file.generation)
  assert.equal((await call('/api/sources/connect', { kind: 'network', target: 'file:///etc/passwd' })).status, 400)
  assert.equal((await health()).generation, sought.generation)
  await success(await call('/api/recording/start', {}))
  await ready(value => value.recorder.phase === 'recording')
  assert.equal((await call('/api/sources/connect', { kind: 'synthetic' })).status, 409)
  await delay(1300)
  await success(await call('/api/recording/stop', {}))
  await ready(value => value.recorder.phase === 'idle')
  const networkVideo = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=320x180:rate=25', '-an', '-c:v', 'libx264', '-f', 'mpegts', 'pipe:1'])
  assert.equal(networkVideo.status, 0, networkVideo.stderr.toString())
  upstream.on('request', (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'video/mp2t' })
    const timer = setInterval(() => response.write(networkVideo.stdout), 300)
    response.once('close', () => clearInterval(timer))
    response.write(networkVideo.stdout)
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamAddress = upstream.address()
  assert.ok(upstreamAddress && typeof upstreamAddress === 'object')
  await success(await call('/api/sources/connect', { kind: 'network', target: `http://127.0.0.1:${upstreamAddress.port}/stream` }))
  const network = await ready(value => value.connected && value.kind === 'network')
  assert.notEqual(network.generation, sought.generation)
  await success(await call('/api/sources/connect', { kind: 'synthetic' }))
  await ready(value => value.connected && value.kind === 'synthetic')
  await stop()
  start()
  await ready()
  const listing: unknown = await (await success(await fetch(host + '/api/vault'))).json()
  assert.ok(isVaultList(listing))
  assert.equal(listing.snapshots[0]?.id, snapshot.id)
  const recording = listing.recordings[0]
  assert.ok(recording && recording.durationMs >= 800 && listing.usedBytes > 0)
  const path = `/api/vault/recordings/${recording.id}/recording.mp4`
  const range = await fetch(host + path, { headers: { Range: 'bytes=0-31' } })
  assert.equal(range.status, 206)
  assert.equal((await range.arrayBuffer()).byteLength, 32)
  const decode = spawnSync(ffmpeg, ['-v', 'error', '-i', host + path, '-f', 'null', '-'], { encoding: 'utf8' })
  // FFmpeg probes the running service, which lives in a child process.
  assert.equal(decode.status, 0, decode.stderr)
  assert.equal((await fetch(host + `/api/vault/recordings/${recording.id}`, { method: 'DELETE', headers: mutation })).status, 204)
  assert.equal((await fetch(host + path)).status, 404)
  assert.equal(stderr, '')
  console.log('Integration passed: exact PNG pixels, file and HTTP sources, source generations, seek, recording, range playback, delete, and Vault reopen.')
} finally { await stop(); upstream.close(); upstream.closeAllConnections(); await rm(temp, { recursive: true, force: true }) }