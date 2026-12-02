import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { record } from '../contracts/index.ts'
import type { RecorderState } from '../contracts/product.ts'
import { isRawFrame, type Frame } from '../engine/frames.ts'
import { VaultQuotaError, type RecordingStage, type Vault } from './vault.ts'

export type { RecorderState } from '../contracts/product.ts'

const fps = 25
const cadenceMs = 1000 / fps
const segmentFrames = fps * 5 * 60
const staleMs = 1500
const overloadMs = 600
const progressTimeoutMs = 2500
const finalizeMs = 8000
const quotaMargin = (capacity: number) => Math.min(1024 ** 2, Math.max(512, Math.floor(capacity / 4)))

interface Sample { frame: Frame; receivedAt: number }
interface Session {
  source: string
  startedAt: number
  latest: Sample
  stopping: boolean
  failure?: string
  wake: (() => void) | undefined
  done: Promise<void>
}

class Encoder {
  readonly child
  readonly ready: Promise<boolean>
  readonly closed: Promise<void>
  private stderr = ''
  private progress = ''
  readonly limit: number
  error: Error | undefined
  exited = false
  code: number | null = null
  signal: NodeJS.Signals | null = null
  frames = 0

  constructor(frame: Frame, stage: RecordingStage) {
    const capacity = stage.capacity()
    if (capacity <= 0) throw new VaultQuotaError()
    // -fs is checked between packets and does not include the final MP4 trailer.
    this.limit = Math.max(1, capacity - quotaMargin(capacity))
    const { width, height } = frame
    const pad = width % 2 || height % 2 ? ['-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2'] : []
    const env = { ...process.env }
    // Do not let an inherited FFREPORT enable an untracked file outside the Vault.
    delete env.FFREPORT
    this.child = spawn(process.env.FRAMESHIFT_FFMPEG || 'ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-xerror', '-nostats', '-progress', 'pipe:1',
      '-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', `${width}x${height}`,
      '-framerate', String(fps), '-i', 'pipe:0', '-an', ...pad,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-threads', '2',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-flush_packets', '1',
      '-fs', String(this.limit), '-f', 'mp4', stage.path,
    ], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    this.ready = new Promise(resolve => {
      this.child.once('spawn', () => resolve(true))
      this.child.once('error', () => resolve(false))
    })
    this.child.on('error', error => { this.error = error })
    this.child.stdin.on('error', error => { this.error = error })
    this.child.stderr.on('data', (data: Buffer) => { this.stderr = (this.stderr + data.toString()).slice(-2048) })
    this.child.stdout.on('data', (data: Buffer) => {
      const lines = (this.progress + data.toString()).split('\n')
      this.progress = (lines.pop() ?? '').slice(-256)
      for (const line of lines) {
        const frameCount = /^frame=\s*(\d+)\s*$/.exec(line)?.[1]
        if (frameCount !== undefined) this.frames = Number(frameCount)
      }
    })
    this.closed = new Promise(resolve => {
      this.child.once('exit', () => { this.exited = true })
      this.child.once('close', (code, signal) => {
        this.exited = true
        this.code = code
        this.signal = signal
        resolve()
      })
    })
  }

  async finish() {
    this.child.stdin.end()
    const timeout = setTimeout(() => {
      this.error = new Error('FFmpeg timed out finalizing the recording.')
      this.child.kill('SIGKILL')
      // A wrapper executable may have passed these pipes to its own children.
      this.child.stdin.destroy()
      this.child.stdout.destroy()
      this.child.stderr.destroy()
    }, finalizeMs)
    try { await this.closed } finally { clearTimeout(timeout) }
  }

  reason() {
    return this.stderr.trim() || this.error?.message || `FFmpeg exited (${this.signal ?? this.code ?? 'unknown'}).`
  }
}

export class Recorder {
  private status: RecorderState = { phase: 'idle' }
  private session: Session | undefined
  private readonly vault: Vault

  constructor(vault: Vault) { this.vault = vault }

  get state(): RecorderState { return { ...this.status } }

  start(frame: Frame, source: string): void {
    if (this.session) throw new Error(`Recording cannot start while ${this.status.phase}.`)
    const first = { frame, receivedAt: performance.now() }
    const session: Session = {
      source, startedAt: Date.now(), latest: first, stopping: false, wake: undefined, done: Promise.resolve(),
    }
    this.session = session
    this.status = { phase: 'starting', startedAt: session.startedAt }
    session.done = Promise.resolve().then(() => this.run(session, first))
  }

  push(frame: Frame): void {
    const session = this.session
    if (!session || session.stopping) return
    const last = session.latest.frame
    if (!isRawFrame(frame) || frame.width !== last.width || frame.height !== last.height || frame.generation !== last.generation) {
      this.requestStop(session, 'The recording source or frame dimensions changed.')
    } else if (frame.frame > last.frame) {
      session.latest = { frame, receivedAt: performance.now() }
    }
  }

  async stop(): Promise<void> {
    const session = this.session
    if (!session) return
    this.requestStop(session)
    await session.done
  }

  private requestStop(session: Session, failure?: string) {
    if (failure !== undefined) session.failure ??= failure
    session.stopping = true
    this.status = { phase: 'finalizing', startedAt: session.startedAt }
    session.wake?.()
  }

  private async run(session: Session, first: Sample) {
    try {
      if (!isRawFrame(first.frame) || typeof session.source !== 'string') throw new Error('Invalid recording frame or source.')
      // A stop during startup still saves the very first frame as a valid short clip.
      let initial = true
      while (initial || !session.stopping) {
        const stage = await this.vault.prepareRecording()
        try {
          if (!initial && session.stopping) break
          const sample = initial ? first : session.latest
          const createdAt = initial ? session.startedAt : Date.now()
          const frames = await this.segment(session, stage, sample)
          await stage.commit({ source: session.source, createdAt, durationMs: frames * cadenceMs })
        } finally {
          await stage.discard()
        }
        initial = false
      }
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)) || 'The recording failed.'
      if (session.failure !== message) session.failure = session.failure ? `${session.failure} ${message}` : message
    } finally {
      this.session = undefined
      this.status = session.failure
        ? { phase: 'failed', startedAt: session.startedAt, error: session.failure.slice(0, 512) }
        : { phase: 'idle' }
    }
  }

  private async segment(session: Session, stage: RecordingStage, first: Sample): Promise<number> {
    const encoder = new Encoder(first.frame, stage)
    let submitted = 0
    let size = 0
    let stoppedByQuota = false
    try {
      if (await encoder.ready) {
        await new Promise<void>(resolve => {
          // Fixed-rate raw video has no timestamps of its own. Schedule on a monotonic clock,
          // not on push rate; hold the latest frame for slow input and drop surplus input.
          const epoch = performance.now()
          let writingSince: number | undefined
          let last = first
          let nextCheck = epoch
          let progressAt = epoch
          let lastEncoded = 0
          let checking = false
          let done = false
          const finish = () => {
            if (done) return
            done = true
            clearInterval(timer)
            session.wake = undefined
            resolve()
          }
          const fail = (message: string) => {
            // Clear the wakeup first: requestStop() also wakes a user-initiated stop.
            finish()
            this.requestStop(session, message)
          }
          const tick = () => {
            if (done) return
            if (encoder.exited || encoder.error) return finish()
            const now = performance.now()
            const due = epoch + submitted * cadenceMs
            if (encoder.frames > lastEncoded) {
              lastEncoded = encoder.frames
              progressAt = now
            }
            if (!session.stopping && now - session.latest.receivedAt > staleMs && submitted) {
              return fail('Recording stopped because the source stopped sending fresh frames.')
            }
            if ((writingSince !== undefined && now - writingSince > overloadMs)
              || (!session.stopping && (now - due > overloadMs || now - progressAt > progressTimeoutMs))) {
              return fail('Recording stopped because the encoder could not keep up.')
            }
            if (!session.stopping) {
              const capacity = stage.capacity()
              if (capacity === 0 || (size > 0 && size >= Math.min(encoder.limit, capacity - quotaMargin(capacity)))) {
                stoppedByQuota = true
                return fail(new VaultQuotaError().message)
              }
              if (!checking && now >= nextCheck) {
                checking = true
                nextCheck = now + 200
                void stat(stage.path).then(info => { size = info.size }, (error: unknown) => {
                  if (!done && (!record(error) || error.code !== 'ENOENT')) fail(`Could not check recording size: ${String(error)}`)
                }).finally(() => { checking = false })
              }
            }
            if (writingSince !== undefined) return
            if (submitted && (session.stopping || submitted >= segmentFrames)) return finish()
            if (now < due) return
            if (submitted && (now - due < cadenceMs || session.latest.receivedAt <= due)) last = session.latest
            const { pixels } = last.frame
            const bytes = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength)
            // Keep exactly one pending pipe write, even when catching up after scheduling jitter.
            writingSince = now
            submitted++
            encoder.child.stdin.write(bytes, error => {
              writingSince = undefined
              if (error) encoder.error = error
              tick()
            })
            if (!session.stopping && this.status.phase === 'starting') {
              this.status = { phase: 'recording', startedAt: session.startedAt }
            }
          }
          const timer = setInterval(tick, cadenceMs / 2)
          session.wake = tick
          tick()
        })
      }
    } finally {
      await encoder.finish()
    }
    if (encoder.code === 0 && encoder.frames > 0 && encoder.frames <= submitted) {
      if (encoder.frames === submitted && !encoder.error) return encoder.frames
      // A -fs hit can make FFmpeg close the pipe early but still finalize a playable prefix.
      if (stoppedByQuota || (await stat(stage.path)).size >= encoder.limit) {
        this.requestStop(session, new VaultQuotaError().message)
        return encoder.frames
      }
    }
    throw new Error(`Recording failed: ${encoder.reason()}`)
  }
}