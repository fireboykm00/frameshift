import { bounded, integer, isBox, isFilters, isFrame, isToken, maxCrop, record, sameFrame, type Box, type Filters, type FrameInfo } from './index.ts'

export type SourceKind = 'none' | 'browser' | 'file' | 'usb' | 'network'
export type SourceState = 'idle' | 'starting' | 'live' | 'paused' | 'reconnecting' | 'disconnected'
export type RecordingMode = 'original' | 'enhanced'
export type RecordingStats = { framesWritten?: number; repeatedFrames?: number }
export type RecorderState = RecordingStats & { phase: 'idle' | 'starting' | 'recording' | 'finalizing' | 'failed'; mode?: RecordingMode; startedAt?: number; error?: string }
export type Preset = 'natural' | 'low-light'
export type Resolution = [width: number, height: number]
export type DetailMethod = 'single-frame' | 'multi-frame-denoise'
export type Camera = { id: string; label: string }
export type SourceDevices = { cameras: Camera[] }
export type ProductHealth = {
  connected: boolean; source: string; generation: string; kind: SourceKind; sourceState: SourceState; sourceError?: string
  buffer: number; recorder: RecorderState; filters: Filters; original: boolean
  recordingCodec?: 'h264' | 'mp4v'; onnx_ready?: boolean; presets?: Record<Preset, Filters>
  sourceResolution?: Resolution; nativeResolution?: Resolution; previewResolution?: Resolution
}
export type PreviewFrame = FrameInfo & { original: boolean; revision: number; contentBox?: Box }
export type ZoomResult = FrameInfo & {
  sourceFrame?: FrameInfo; box: Box; scale: number; framesUsed: number; resultId: string
  aiUsed?: boolean; method?: DetailMethod; coverage?: number; aiError?: string; processingMs?: number; studioPreset?: string
}
export type SnapshotItem = {
  id: string; createdAt: number; source: string; frame: FrameInfo; box: Box; filters: Filters
  scale: number; framesUsed: number; sizeBytes: number; aiUsed?: boolean; aiAsset?: boolean; method?: DetailMethod; modelSha256?: string; studioPreset?: string
}
export type RecordingItem = RecordingStats & { id: string; createdAt: number; source: string; durationMs: number; sizeBytes: number; mode?: RecordingMode }
export type VaultList = { snapshots: SnapshotItem[]; recordings: RecordingItem[]; usedBytes: number; quotaBytes: number }

export const count = (value: unknown): value is number => integer(value, 0, Number.MAX_SAFE_INTEGER)
export const label = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512
const optionalLabel = (value: unknown) => value === undefined || label(value)
const kind = (value: unknown): value is SourceKind => value === 'none' || value === 'browser' || value === 'file' || value === 'usb' || value === 'network'
const state = (value: unknown): value is SourceState => value === 'idle' || value === 'starting' || value === 'live' || value === 'paused' || value === 'reconnecting' || value === 'disconnected'
const optionalBoolean = (value: unknown) => value === undefined || typeof value === 'boolean'
const optionalMode = (value: unknown) => value === undefined || value === 'original' || value === 'enhanced'
const optionalMethod = (value: unknown) => value === undefined || value === 'single-frame' || value === 'multi-frame-denoise'
const optionalResolution = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 2
  && integer(value[0], 1, Number.MAX_SAFE_INTEGER) && integer(value[1], 1, Number.MAX_SAFE_INTEGER))
const recordingStats = (value: Record<string, unknown>) => (value.framesWritten === undefined || count(value.framesWritten))
  && (value.repeatedFrames === undefined || count(value.repeatedFrames))

export function isRecorderState(value: unknown): value is RecorderState {
  return record(value) && (value.phase === 'idle' || value.phase === 'starting' || value.phase === 'recording' || value.phase === 'finalizing' || value.phase === 'failed')
    && (value.startedAt === undefined || count(value.startedAt)) && optionalLabel(value.error) && optionalMode(value.mode) && recordingStats(value)
}
export function isHealth(value: unknown): value is ProductHealth {
  return record(value) && typeof value.connected === 'boolean' && label(value.source) && isToken(value.generation) && kind(value.kind)
    && state(value.sourceState) && optionalLabel(value.sourceError) && integer(value.buffer, 0, 8)
    && isRecorderState(value.recorder) && isFilters(value.filters) && typeof value.original === 'boolean'
    && (value.recordingCodec === undefined || value.recordingCodec === 'h264' || value.recordingCodec === 'mp4v')
    && optionalBoolean(value.onnx_ready) && optionalResolution(value.sourceResolution) && optionalResolution(value.nativeResolution) && optionalResolution(value.previewResolution)
    && (value.presets === undefined || (record(value.presets) && isFilters(value.presets.natural) && isFilters(value.presets['low-light'])))
}
export function isCamera(value: unknown): value is Camera {
  return record(value) && label(value.id) && label(value.label)
}
export function isSourceDevices(value: unknown): value is SourceDevices {
  return record(value) && Array.isArray(value.cameras) && value.cameras.every(isCamera)
}
function isFrameBox(value: unknown, frame: FrameInfo): value is Box {
  return isBox(value) && value.x + value.width <= frame.width && value.y + value.height <= frame.height
}
export function isCrop(value: unknown, frame: FrameInfo): value is Box {
  return isFrameBox(value, frame) && value.width <= maxCrop && value.height <= maxCrop
}
export function isPreviewFrame(value: unknown): value is PreviewFrame {
  return record(value) && isFrame(value) && typeof value.original === 'boolean' && count(value.revision)
    && (value.contentBox === undefined || isFrameBox(value.contentBox, value))
}
export function isZoomResult(value: unknown): value is ZoomResult {
  if (!record(value) || !isFrame(value)) return false
  const source = value.sourceFrame === undefined ? value : value.sourceFrame
  return isFrame(source) && sameFrame(source, value) && source.capturedAt === value.capturedAt && isCrop(value.box, source)
    && integer(value.scale, 1, 4) && integer(value.framesUsed, 1, 8) && isToken(value.resultId)
    && optionalBoolean(value.aiUsed) && optionalMethod(value.method) && optionalLabel(value.aiError) && optionalLabel(value.studioPreset)
    && (value.coverage === undefined || bounded(value.coverage, 0, 1))
    && (value.processingMs === undefined || bounded(value.processingMs, 0, Number.MAX_SAFE_INTEGER))
}
export function isSnapshotItem(value: unknown): value is SnapshotItem {
  return record(value) && isToken(value.id) && count(value.createdAt) && label(value.source) && isFrame(value.frame)
    && isCrop(value.box, value.frame) && isFilters(value.filters) && integer(value.scale, 1, 4) && integer(value.framesUsed, 1, 8) && count(value.sizeBytes)
    && optionalBoolean(value.aiUsed) && optionalBoolean(value.aiAsset) && optionalMethod(value.method) && optionalLabel(value.studioPreset)
    && (value.modelSha256 === undefined || (typeof value.modelSha256 === 'string' && /^[a-f0-9]{64}$/i.test(value.modelSha256)))
}
export function isRecordingItem(value: unknown): value is RecordingItem {
  return record(value) && isToken(value.id) && count(value.createdAt) && label(value.source)
    && count(value.durationMs) && count(value.sizeBytes) && optionalMode(value.mode) && recordingStats(value)
}
export function isVaultList(value: unknown): value is VaultList {
  return record(value) && Array.isArray(value.snapshots) && value.snapshots.every(isSnapshotItem)
    && Array.isArray(value.recordings) && value.recordings.every(isRecordingItem) && count(value.usedBytes) && count(value.quotaBytes)
}