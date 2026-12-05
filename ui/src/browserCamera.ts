import { isHealth } from '../../contracts/product.ts'
import { checked, request } from './api.ts'

export function cameraProblem() {
  if (!window.isSecureContext) return 'Open FrameShift at the localhost address printed in the terminal.'
  if (!navigator.mediaDevices?.getUserMedia) return 'This browser can’t share a camera. Try another browser or open a video file.'
  return ''
}

export function cameraError(reason: unknown): string {
  if (reason instanceof DOMException) {
    switch (reason.name) {
      case 'NotAllowedError': return 'Camera access was blocked. In the browser’s site settings, allow Camera, then try again. Also check your device’s privacy settings.'
      case 'NotFoundError': return 'No camera was found. Plug one in, then try again, or open a video file.'
      case 'NotReadableError': return 'The camera is busy or unavailable. Close other apps using it and try again.'
      case 'TimeoutError': return 'The camera didn’t start in time. Check the browser permission prompt and try again.'
    }
  }
  return reason instanceof Error ? reason.message : 'Could not open this camera.'
}

export async function openCamera(deviceId: string, signal: AbortSignal) {
  const problem = cameraProblem()
  if (problem) throw new Error(problem)
  const stream = await new Promise<MediaStream>((resolve, reject) => {
    const permission = AbortSignal.any([signal, AbortSignal.timeout(45_000)])
    const abort = () => reject(permission.reason)
    permission.addEventListener('abort', abort, { once: true })
    if (permission.aborted) { abort(); return }
    void navigator.mediaDevices.getUserMedia({ audio: false, video: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } }),
      width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 15 },
    } }).then(value => {
      if (permission.aborted) value.getTracks().forEach(track => track.stop())
      else resolve(value)
    }, reject).finally(() => permission.removeEventListener('abort', abort))
  })
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.srcObject = stream
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { alpha: false })
  const transfer = new AbortController()
  let timer: number | undefined
  let paused = false
  let sending: Promise<Response> | undefined
  function stop() {
    transfer.abort()
    window.clearTimeout(timer)
    stream.getTracks().forEach(track => track.stop())
    video.srcObject = null
  }
  const onAbort = () => stop()
  signal.addEventListener('abort', onAbort, { once: true })

  async function send(generation?: string) {
    const width = video.videoWidth, height = video.videoHeight
    if (!context || !width || !height || video.readyState < 2 || !stream.active) throw new Error('The camera stopped sending video.')
    const scale = Math.min(1, 1920 / Math.max(width, height), 1080 / Math.min(width, height))
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale))
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    context.drawImage(video, 0, 0, w, h)
    const frame = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
    if (!frame) throw new Error('Could not read a frame from this camera.')
    return request(`/sources/browser${generation ? `?generation=${generation}` : ''}`, { method: 'POST', body: frame,
      headers: { 'Content-Type': 'image/png', 'X-FrameShift-Request': '1' },
      signal: AbortSignal.any([transfer.signal, AbortSignal.timeout(5500)]),
    })
  }

  try {
    signal.throwIfAborted()
    await video.play()
    const health = await checked(await send(), isHealth)
    return { health, stop, async pause() {
      paused = true
      await sending?.catch(() => undefined)
    }, resume: () => { paused = false }, run(onError: (reason: unknown) => void) {
      let lastOk = performance.now()
      async function next() {
        if (transfer.signal.aborted) return
        if (paused) {
          timer = window.setTimeout(() => void next(), 67)
          return
        }
        const started = performance.now()
        try {
          sending = send(health.generation)
          await sending
          lastOk = performance.now()
        } catch (reason) {
          if (!transfer.signal.aborted && (!stream.active || performance.now() - lastOk > 5500)) {
            stop()
            onError(reason)
            return
          }
        } finally { sending = undefined }
        if (!transfer.signal.aborted) timer = window.setTimeout(() => void next(), Math.max(0, 67 - (performance.now() - started)))
      }
      void next()
    } }
  } catch (error) {
    stop()
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export type BrowserCamera = Awaited<ReturnType<typeof openCamera>>