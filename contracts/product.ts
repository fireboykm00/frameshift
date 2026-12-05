import { bounded, integer, isBox, isFilters, isFrame, isToken, maxCrop, record, sameFrame, type Box, type Filters, type FrameInfo } from './index.ts'
import gradeControls from '../backend/app/grade-controls.json' with { type: 'json' }

export const mixerAxes = ['Hue', 'Saturation', 'Luminance'] as const
export const mixerBands = Object.keys(gradeControls.mixer) as (keyof typeof gradeControls.mixer)[]
export type MixerKey = `${Lowercase<(typeof mixerBands)[number]>}${(typeof mixerAxes)[number]}`
export type GradeKey = Exclude<keyof typeof gradeControls.main | keyof typeof gradeControls.light | keyof typeof gradeControls.color
  | keyof typeof gradeControls.effects | keyof typeof gradeControls.detail, 'denoise'> | MixerKey
export type ProductFilters = Filters & Partial<Record<GradeKey, number>>
export type Control = { key: GradeKey | 'denoise'; label: string; min: number; max: number; step: number; initial: number }

function controls(group: Record<string, (string | number)[]>): Control[] {
  return Object.entries(group).map(([key, row]) => ({ key: key as Control['key'], label: String(row[0]),
    min: Number(row[1]), max: Number(row[2]), step: Number(row[3]), initial: Number(row[4]) }))
}

export const mainControls = controls(gradeControls.main)
export const adjustmentGroups = { Light: controls(gradeControls.light), Color: controls(gradeControls.color),
  Effects: controls(gradeControls.effects), Detail: controls(gradeControls.detail) }
export const mixerControls = (band: (typeof mixerBands)[number]): Control[] => mixerAxes.map(label => ({
  key: `${band.toLowerCase()}${label}` as MixerKey, label, min: -100, max: 100, step: 1,
  initial: label === 'Saturation' ? (gradeControls.mixer[band][1] ?? 0) : 0,
}))
const colorControls = [...mainControls, ...Object.values(adjustmentGroups).flat(), ...mixerBands.flatMap(mixerControls)]
export const enhancedDefaults: ProductFilters = { brightness: 1, contrast: .32, denoise: Number(gradeControls.main.denoise[4]) / 100,
  ...Object.fromEntries(colorControls.filter(({ key }) => key !== 'denoise').map(({ key, initial }) => [key, initial])) }

export function isProductFilters(value: unknown): value is ProductFilters {
  return isFilters(value) && record(value) && colorControls.every(({ key, min, max }) =>
    key === 'denoise' || value[key] === undefined || bounded(value[key], min, max))
}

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
  buffer: number; recorder: RecorderState; filters: ProductFilters; original: boolean
  recordingCodec?: 'h264' | 'mp4v'; onnx_ready?: boolean; presets?: Record<Preset, ProductFilters>
  sourceResolution?: Resolution; nativeResolution?: Resolution; previewResolution?: Resolution
}
export type PreviewFrame = FrameInfo & { original: boolean; revision: number; contentBox?: Box }
export type ZoomResult = FrameInfo & {
  sourceFrame?: FrameInfo; box: Box; scale: number; framesUsed: number; resultId: string
  aiUsed?: boolean; method?: DetailMethod; coverage?: number; aiError?: string; processingMs?: number; pipelineVersion?: string; adjustmentRevision?: number
}
export type SnapshotItem = {
  id: string; createdAt: number; source: string; frame: FrameInfo; box: Box; filters: ProductFilters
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
    && isRecorderState(value.recorder) && isProductFilters(value.filters) && typeof value.original === 'boolean'
    && (value.recordingCodec === undefined || value.recordingCodec === 'h264' || value.recordingCodec === 'mp4v')
    && optionalBoolean(value.onnx_ready) && optionalResolution(value.sourceResolution) && optionalResolution(value.nativeResolution) && optionalResolution(value.previewResolution)
    && (value.presets === undefined || (record(value.presets) && isProductFilters(value.presets.natural) && isProductFilters(value.presets['low-light'])))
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
    && optionalBoolean(value.aiUsed) && optionalMethod(value.method) && optionalLabel(value.aiError) && optionalLabel(value.pipelineVersion)
    && (value.coverage === undefined || bounded(value.coverage, 0, 1))
    && (value.processingMs === undefined || bounded(value.processingMs, 0, Number.MAX_SAFE_INTEGER))
    && (value.adjustmentRevision === undefined || count(value.adjustmentRevision))
}
export function isSnapshotItem(value: unknown): value is SnapshotItem {
  return record(value) && isToken(value.id) && count(value.createdAt) && label(value.source) && isFrame(value.frame)
    && isCrop(value.box, value.frame) && isProductFilters(value.filters) && integer(value.scale, 1, 4) && integer(value.framesUsed, 1, 8) && count(value.sizeBytes)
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