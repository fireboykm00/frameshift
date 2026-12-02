import { execFile, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { open, readdir, readFile, type FileHandle } from 'node:fs/promises'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { isToken } from '../contracts/index.ts'
import { isRawFrame, type Frame } from '../engine/frames.ts'

export type SourceSpec = { kind: 'synthetic' }
  | { kind: 'file'; path: string; label: string; loop: boolean; seek?: number }
  | { kind: 'usb'; device: string; label: string }
  | { kind: 'network'; url: string; label: string }

export type SourceHandle = { stop(): Promise<void>; pause?(): void; resume?(): void }

const width = 640
const height = 360
const frameBytes = width * height * 4
const startupMs = 8_000
const idleMs = 12_000
const deviceName = /^video\d{1,10}$/
const ffmpeg = () => process.env.FRAMESHIFT_FFMPEG || 'ffmpeg'

function ffmpegEnv() {
  const env = { ...process.env }
  // FFREPORT would otherwise write command lines (including network URLs) to disk.
  delete env.FFREPORT
  return env
}

function fileInputError(error: unknown): Error {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  if (code === 'ENOENT') return new Error('The video file was not found.')
  return new Error('The video file could not be read.')
}

function lifecycle(onFrame: (frame: Frame) => void, onEnd: (message: string) => void, shutdown: () => Promise<void>) {
  const opened = Promise.withResolvers<SourceHandle>()
  let ready = false
  let stopping: Promise<void> | undefined
  let timer: NodeJS.Timeout | undefined

  function end(message?: string): Promise<void> {
    if (stopping) return stopping
    clearTimeout(timer)
    stopping = Promise.resolve().then(shutdown)
    if (!ready) opened.reject(new Error(message ?? 'Source stopped before its first frame.'))
    else if (message) onEnd(message)
    return stopping
  }

  function watch(ms: number, message: string) {
    clearTimeout(timer)
    timer = setTimeout(() => { void end(message) }, ms)
  }

  const handle: SourceHandle = { stop: () => end() }
  watch(startupMs, 'Timed out waiting for the first frame.')
  return {
    handle, opened: opened.promise, end,
    get active() { return !stopping },
    suspend: () => clearTimeout(timer),
    watchIdle: () => watch(idleMs, 'The source stopped producing frames.'),
    push(frame: Frame) {
      if (stopping) return
      watch(idleMs, 'The source stopped producing frames.')
      try {
        onFrame(frame)
      } catch {
        void end('The frame consumer failed.')
        return
      }
      if (!ready) {
        ready = true
        opened.resolve(handle)
      }
    },
  }
}

function synthetic(generation: string, onFrame: (frame: Frame) => void, onEnd: (message: string) => void) {
  const token = isToken(generation) ? generation : randomUUID()
  const script = new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url)
  const worker = new Worker(script, { workerData: { kind: 'capture', generation: token }, execArgv: [] })
  let exited = false
  const state = lifecycle(onFrame, onEnd, async () => { if (!exited) await worker.terminate() })
  worker.on('message', (message: unknown) => {
    if (!state.active || !isRawFrame(message) || message.generation !== token || message.width !== width || message.height !== height) return
    state.push(token === generation ? message : { ...message, generation })
    if (state.active) worker.postMessage('ready')
  })
  worker.on('error', () => { void state.end('The synthetic capture worker failed.') })
  worker.on('exit', () => {
    exited = true
    void state.end('The synthetic capture worker exited.')
  })
  return state.opened
}

// Restrict autodetection to self-contained media demuxers, not playlists or scripts.
const videoFormats = 'mov,matroska,webm,avi,mpeg,mpegts,flv,ogg'
const httpFormats = `${videoFormats},mjpeg,mpjpeg,h264,hevc`
const contain = "scale=w='max(1,min(640,round(360*dar)))':h='max(1,min(360,round(640/dar)))',setsar=1,format=rgba,pad=640:360:(ow-iw)/2:(oh-ih)/2"

function inputOptions(spec: Exclude<SourceSpec, { kind: 'synthetic' }>): string[] {
  if (spec.kind === 'file') {
    const seek = spec.seek ?? 0
    if (!Number.isFinite(seek) || seek < 0 || seek > Number.MAX_SAFE_INTEGER / 1_000_000) throw new Error('Invalid file seek time.')
    // A seekable inherited fd supports MP4 indexes, looping and seek without
    // making the `file` protocol available to demuxers. Requires FFmpeg's fd protocol.
    return ['-protocol_whitelist', 'fd', '-format_whitelist', videoFormats, '-re',
      ...(spec.loop ? ['-stream_loop', '-1'] : []), ...(seek ? ['-ss', seek.toFixed(6)] : []), '-i', 'fd:']
  }
  if (spec.kind === 'usb') {
    if (process.platform !== 'linux' || !spec.device.startsWith('/dev/') || !deviceName.test(spec.device.slice(5))) {
      throw new Error('A Linux V4L2 device such as /dev/video0 is required.')
    }
    return ['-f', 'v4l2', '-protocol_whitelist', 'none', '-i', spec.device]
  }

  const url = URL.parse(spec.url)
  if (!url?.hostname || !/^(https?|rtsp):\/\//i.test(spec.url) || /[\u0000-\u0020\u007f]/.test(spec.url)) {
    throw new Error('A valid HTTP, HTTPS, or RTSP URL is required.')
  }
  // RTSP uses interleaved TCP only. HTTP redirects can still reach other network
  // hosts: this is a protocol restriction, not a network sandbox or SSRF policy.
  if (url.protocol === 'rtsp:') {
    return ['-protocol_whitelist', 'tcp', '-f', 'rtsp', '-rtsp_transport', 'tcp', '-timeout', '5000000', '-i', spec.url]
  }
  return ['-protocol_whitelist', 'http,https,tcp,tls', '-format_whitelist', httpFormats,
    '-rw_timeout', '5000000', '-i', spec.url]
}

function decoded(spec: Exclude<SourceSpec, { kind: 'synthetic' }>, input: string[], file: FileHandle | undefined,
  generation: string, onFrame: (frame: Frame) => void, onEnd: (message: string) => void) {
  const child = spawn(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostdin',
    '-max_alloc', '67108864', '-filter_threads', '1', '-max_pixels', '16777216', '-max_streams', '16',
    '-threads', '2', '-probesize', '2000000', '-analyzeduration', '2000000', ...input,
    '-map', '0:V:0', '-an', '-sn', '-dn', '-vf', contain, '-fpsmax', '25',
    '-threads', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], {
    // Never forward decoder stderr: it can contain paths or URL credentials.
    stdio: [file?.fd ?? 'ignore', 'pipe', 'ignore'], env: ffmpegEnv(), windowsHide: true, shell: false,
  })
  const stdout = child.stdout
  if (!stdout) {
    child.on('error', () => {})
    child.kill()
    throw new Error('FFmpeg did not provide a video output pipe.')
  }

  let exited = false
  let paused = false
  let sequence = 0
  let partial = new Uint8ClampedArray(frameBytes)
  let offset = 0
  let latest: Frame | undefined
  let delivery: NodeJS.Immediate | undefined
  const closed = new Promise<void>(resolve => { child.once('close', () => { exited = true; resolve() }) })
  const state = lifecycle(onFrame, onEnd, () => {
    discard()
    stdout.destroy()
    if (!exited && child.exitCode === null && child.signalCode === null) {
      if (paused) child.kill('SIGCONT')
      child.kill('SIGKILL')
    }
    return closed
  })

  function discard() {
    if (delivery) clearImmediate(delivery)
    delivery = undefined
    latest = undefined
  }

  function deliver() {
    const frame = latest
    discard()
    if (frame && !paused) state.push(frame)
  }

  // Never enqueue frames. Keep one partially assembled frame and replace the
  // latest complete frame until delivery; an emitted buffer is never reused.
  // Rawvideo does not expose PTS, so capturedAt is the local receive time;
  // this cannot remove latency already present in the camera or its transport.
  stdout.on('data', (chunk: Buffer) => {
    if (!state.active) return
    for (let start = 0; start < chunk.length;) {
      const count = Math.min(frameBytes - offset, chunk.length - start)
      partial.set(chunk.subarray(start, start + count), offset)
      start += count
      offset += count
      if (offset === frameBytes) {
        offset = 0
        sequence++
        if (paused) continue
        const pixels = partial
        partial = latest?.pixels ?? new Uint8ClampedArray(frameBytes)
        latest = { generation, frame: sequence, capturedAt: Date.now(), width, height, pixels }
        delivery ??= setImmediate(deliver)
      }
    }
  })
  stdout.on('error', () => { void state.end('The FFmpeg frame stream failed.') })
  child.on('error', () => { void state.end('Unable to start or control FFmpeg.') })
  child.on('close', (code) => {
    deliver()
    // If the last frame also opened the source, give its caller a turn to
    // commit the staged frame before reporting EOF.
    setImmediate(() => { void state.end(code === 0 && sequence > 0 && spec.kind === 'file'
      ? 'Playback ended.' : 'FFmpeg closed the source. Check the input and FFmpeg support.') })
  })

  // File playback controls are process-level on Linux. The frame clock may
  // catch up after resuming; this is not a frame-accurate playback transport.
  if (process.platform === 'linux' && spec.kind === 'file') {
    state.handle.pause = () => {
      if (!state.active || paused || !child.kill('SIGSTOP')) return
      paused = true
      discard()
      state.suspend()
    }
    state.handle.resume = () => {
      if (!state.active || !paused || !child.kill('SIGCONT')) return
      paused = false
      state.watchIdle()
    }
  }
  return state.opened
}

/** Startup failures reject; onEnd reports unsolicited termination only after a frame was delivered. */
export async function openSource(spec: SourceSpec, generation: string,
  onFrame: (frame: Frame) => void, onEnd: (message: string) => void): Promise<SourceHandle> {
  if (spec.kind === 'synthetic') return synthetic(generation, onFrame, onEnd)
  const input = inputOptions(spec)
  if (spec.kind !== 'file') return decoded(spec, input, undefined, generation, onFrame, onEnd)
  if (!spec.path || spec.path.includes('\0')) throw new Error('Invalid video file path.')
  // Open nonblocking so, for example, a FIFO cannot wait for a writer before
  // we can refuse it. The open descriptor, not the pathname, goes to FFmpeg.
  const file = await open(resolve(spec.path), constants.O_RDONLY | constants.O_NONBLOCK)
    .catch((error: unknown) => { throw fileInputError(error) })
  try {
    const info = await file.stat().catch((error: unknown) => { throw fileInputError(error) })
    if (!info.isFile()) throw new Error('A regular video file is required.')
    return decoded(spec, input, file, generation, onFrame, onEnd)
  } finally {
    // Spawn has already inherited its own descriptor. Don't delay attaching
    // to the startup promise, which may reject immediately (e.g. missing FFmpeg).
    void file.close().catch(() => {})
  }
}

/** Best-effort V4L2 enumeration; some nodes may be metadata-only or inaccessible. */
export async function listCameras(): Promise<{ id: string; label: string }[]> {
  if (process.platform !== 'linux') return []
  const entries = await readdir('/dev', { withFileTypes: true }).catch(() => [])
  const devices = entries.filter(entry => entry.isCharacterDevice() && deviceName.test(entry.name))
    .sort((a, b) => Number(a.name.slice(5)) - Number(b.name.slice(5))).slice(0, 64)
  return Promise.all(devices.map(async ({ name }) => {
    const id = `/dev/${name}`
    const label = await readFile(`/sys/class/video4linux/${name}/name`, 'utf8').catch(() => '')
    return { id, label: label.trim() || id }
  }))
}

/** Check the configured executable, not its individual codecs, demuxers or devices. */
export async function mediaAvailable(): Promise<boolean> {
  return new Promise(resolve => {
    execFile(ffmpeg(), ['-version'], { env: ffmpegEnv(), timeout: 2_500, maxBuffer: 16_384, killSignal: 'SIGKILL', windowsHide: true },
      error => resolve(!error))
  })
}