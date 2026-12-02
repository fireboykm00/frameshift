import { integer, isBox, isFilters, isFrame, isToken, maxCrop, record, type Box, type Filters, type FrameInfo } from './index.ts'

export type SourceKind = 'synthetic' | 'file' | 'usb' | 'network'
export type SourceState = 'starting' | 'live' | 'paused' | 'reconnecting' | 'disconnected'
export type RecorderState = { phase: 'idle' | 'starting' | 'recording' | 'finalizing' | 'failed'; startedAt?: number; error?: string }
export type Camera = { id: string; label: string }
export type SourceDevices = { cameras: Camera[] }
export type ProductHealth = {
  connected: boolean; source: string; generation: string; kind: SourceKind; sourceState: SourceState; sourceError?: string
  buffer: number; recorder: RecorderState; filters: Filters; original: boolean
  recordingCodec?: 'h264' | 'mp4v'
}
export type SnapshotItem = {
  id: string; createdAt: number; source: string; frame: FrameInfo; box: Box; filters: Filters
  scale: number; framesUsed: number; sizeBytes: number
}
export type RecordingItem = { id: string; createdAt: number; source: string; durationMs: number; sizeBytes: number }
export type VaultList = { snapshots: SnapshotItem[]; recordings: RecordingItem[]; usedBytes: number; quotaBytes: number }

export const count = (value: unknown): value is number => integer(value, 0, Number.MAX_SAFE_INTEGER)
export const label = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512
const optionalLabel = (value: unknown) => value === undefined || label(value)
const kind = (value: unknown): value is SourceKind => value === 'synthetic' || value === 'file' || value === 'usb' || value === 'network'
const state = (value: unknown): value is SourceState => value === 'starting' || value === 'live' || value === 'paused' || value === 'reconnecting' || value === 'disconnected'

export function isRecorderState(value: unknown): value is RecorderState {
  return record(value) && (value.phase === 'idle' || value.phase === 'starting' || value.phase === 'recording' || value.phase === 'finalizing' || value.phase === 'failed')
    && (value.startedAt === undefined || count(value.startedAt)) && optionalLabel(value.error)
}
export function isHealth(value: unknown): value is ProductHealth {
  return record(value) && typeof value.connected === 'boolean' && label(value.source) && isToken(value.generation) && kind(value.kind)
    && state(value.sourceState) && optionalLabel(value.sourceError) && integer(value.buffer, 0, 8)
    && isRecorderState(value.recorder) && isFilters(value.filters) && typeof value.original === 'boolean'
    && (value.recordingCodec === undefined || value.recordingCodec === 'h264' || value.recordingCodec === 'mp4v')
}
export function isCamera(value: unknown): value is Camera {
  return record(value) && label(value.id) && label(value.label)
}
export function isSourceDevices(value: unknown): value is SourceDevices {
  return record(value) && Array.isArray(value.cameras) && value.cameras.every(isCamera)
}
export function isCrop(value: unknown, frame: FrameInfo): value is Box {
  return isBox(value) && value.width <= maxCrop && value.height <= maxCrop
    && value.x + value.width <= frame.width && value.y + value.height <= frame.height
}
export function isSnapshotItem(value: unknown): value is SnapshotItem {
  return record(value) && isToken(value.id) && count(value.createdAt) && label(value.source) && isFrame(value.frame)
    && isCrop(value.box, value.frame) && isFilters(value.filters) && integer(value.scale, 2, 4) && integer(value.framesUsed, 1, 8) && count(value.sizeBytes)
}
export function isRecordingItem(value: unknown): value is RecordingItem {
  return record(value) && isToken(value.id) && count(value.createdAt) && label(value.source)
    && count(value.durationMs) && count(value.sizeBytes)
}
export function isVaultList(value: unknown): value is VaultList {
  return record(value) && Array.isArray(value.snapshots) && value.snapshots.every(isSnapshotItem)
    && Array.isArray(value.recordings) && value.recordings.every(isRecordingItem) && count(value.usedBytes) && count(value.quotaBytes)
}