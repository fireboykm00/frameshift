import type { DetailMethod, RecordingMode, RecordingStats } from '../../contracts/product.ts'

export function detailMethodLabel(method: DetailMethod) {
  return method === 'multi-frame-denoise' ? 'Multi-frame denoising' : 'Single-frame enhancement'
}

export function recordingModeLabel(mode: RecordingMode) {
  return mode === 'original' ? 'Original quality' : 'Enhanced'
}

export function recordingStatsLabel({ framesWritten, repeatedFrames }: RecordingStats) {
  return [framesWritten === undefined ? '' : `${framesWritten.toLocaleString()} frames written`,
    repeatedFrames === undefined ? '' : `${repeatedFrames.toLocaleString()} repeated`].filter(Boolean).join(' · ')
}