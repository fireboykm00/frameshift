import { record } from '../../contracts/index.ts'
import type { RecorderState } from '../../contracts/product.ts'

export async function request(path: string, init?: RequestInit) {
  const response = await fetch(`/api${path}`, init)
  if (!response.ok) {
    const detail: unknown = await response.json().catch(() => null)
    throw new Error(record(detail) && typeof detail.error === 'string' ? detail.error : 'Request failed. Try again.')
  }
  return response
}

export function mutation(path: string, data?: unknown, method = 'POST', signal?: AbortSignal) {
  const headers: Record<string, string> = { 'X-FrameShift-Request': '1' }
  if (data === undefined) return request(path, { method, headers, signal: signal ?? null })
  headers['Content-Type'] = 'application/json'
  return request(path, { method, headers, body: JSON.stringify(data), signal: signal ?? null })
}

export async function checked<T>(response: Response, guard: (value: unknown) => value is T): Promise<T> {
  const data: unknown = await response.json()
  if (!guard(data)) throw new Error('Unexpected response from FrameShift. Try again.')
  return data
}

export function message(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback
}

export function recorderActive(recorder: RecorderState) {
  return recorder.phase === 'starting' || recorder.phase === 'recording' || recorder.phase === 'finalizing'
}