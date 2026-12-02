import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { bounded, defaults, isFilters, isFrame, isToken, record, sameFrame, zoomScale, type Box, type Filters, type FrameInfo } from '../../contracts/index.ts'
import { count, isCrop, isHealth, isRecorderState, isSnapshotItem, type ProductHealth, type SourceState } from '../../contracts/product.ts'
import { clampBox, dragBox, fit, sourcePoint, type Point } from '../../engine/geometry.ts'
import { checked, message, mutation, recorderActive, request } from './api.ts'
import { SourceConnector } from './SourceConnector.tsx'

type Preview = FrameInfo & { original: boolean; revision: number }
type Selection = { info: Preview; box: Box; pin: Promise<string | null> }
type Scale = 2 | 3 | 4
type Comparison = { selection: Selection; box: Box; scale: Scale; original: ArrayBuffer; enhanced: ArrayBuffer; framesUsed: number; resultId: string; mode: ZoomMode; processingMs?: number }
type ZoomMode = 'single' | 'multi' | 'mfsr_ai'

const statusLabels: Record<SourceState, string> = { starting: 'Starting', live: 'Live', paused: 'Paused', reconnecting: 'Reconnecting', disconnected: 'Disconnected' }
const controls: { key: keyof Filters; label: string; min: number; max: number; step: number }[] = [
  { key: 'denoise', label: 'Denoise', min: 0, max: 1, step: 0.05 },
  { key: 'brightness', label: 'Brightness', min: 0.5, max: 2.2, step: 0.05 },
  { key: 'contrast', label: 'Contrast', min: 0, max: 4, step: 0.1 },
]

function paint(canvas: HTMLCanvasElement, pixels: ArrayBuffer, width: number, height: number) {
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
  canvas.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0)
}

function header(response: Response): unknown {
  return JSON.parse(response.headers.get('X-FrameShift') ?? 'null')
}

function CropCanvas({ label, box, scale, pixels }: { label: string; box: Box; scale: Scale; pixels: ArrayBuffer }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (ref.current) paint(ref.current, pixels, box.width * scale, box.height * scale)
  }, [box, scale, pixels])
  return <figure><canvas ref={ref} aria-label={`${label} detail`} /><figcaption>{label}</figcaption></figure>
}

export function Live() {
  const stage = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const inspectHeading = useRef<HTMLHeadingElement>(null)
  const returnTo = useRef<HTMLButtonElement>(null)
  const frame = useRef<Preview>(undefined)
  const selectionRef = useRef<Selection | null>(null)
  const latestPin = useRef<{ info: Preview; pin: Promise<string | null>; expires: number }>(undefined)
  const drag = useRef<{ pointerId: number; anchor: Point }>(null)
  const zoomVersion = useRef(0)
  const adjustmentQueue = useRef(Promise.resolve())
  const adjustmentTimer = useRef<number | undefined>(undefined)
  const adjustmentVersion = useRef(0)
  const adjustmentPending = useRef(false)
  const adjustmentFailed = useRef(false)
  const minimumRevision = useRef(0)
  const healthRef = useRef<ProductHealth>(undefined)
  const healthVersion = useRef(0)
  const [health, setHealth] = useState<ProductHealth>()
  const [offline, setOffline] = useState(false)
  const [previewFailed, setPreviewFailed] = useState(false)
  const [opening, setOpening] = useState(false)
  const [retry, setRetry] = useState(0)
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>()
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 })
  const [filters, setFilters] = useState(defaults)
  const [original, setOriginal] = useState(false)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [comparison, setComparison] = useState<Comparison>()
  const [error, setError] = useState('')
  const [adjustmentError, setAdjustmentError] = useState('')
  const [sourceError, setSourceError] = useState('')
  const [recordError, setRecordError] = useState('')
  const [pending, setPending] = useState(false)
  const [multi, setMulti] = useState(false)
  const [ai, setAi] = useState(false)
  const [scale, setScale] = useState<Scale>(zoomScale)
  const [save, setSave] = useState<{ id: string; state: 'saving' | 'saved' | 'failed'; message?: string }>()
  const [playbackBusy, setPlaybackBusy] = useState(false)
  const [recordBusy, setRecordBusy] = useState(false)
  const [seek, setSeek] = useState('0')

  const updateSelection = useCallback((value: Selection | null) => {
    selectionRef.current = value
    setSelection(value)
  }, [])

  const cancel = useCallback((restoreFocus = false) => {
    const active = drag.current
    drag.current = null
    if (active && stage.current?.hasPointerCapture(active.pointerId)) stage.current.releasePointerCapture(active.pointerId)
    zoomVersion.current++
    setPending(false)
    setError('')
    updateSelection(null)
    if (restoreFocus) stage.current?.focus({ preventScroll: true })
  }, [updateSelection])

  const applyHealth = useCallback((value: ProductHealth) => {
    if (healthRef.current?.generation !== value.generation) {
      cancel(Boolean(selectionRef.current && document.activeElement?.closest('.selection-tools')))
      frame.current = undefined
      latestPin.current = undefined
      canvas.current?.removeAttribute('data-frame')
      canvas.current?.removeAttribute('data-revision')
      canvas.current?.removeAttribute('data-original')
      setDimensions(undefined)
      setPreviewFailed(false)
      setComparison(undefined)
    } else if (value.sourceState === 'disconnected' && selectionRef.current) {
      cancel(Boolean(document.activeElement?.closest('.selection-tools')))
    }
    healthRef.current = value
    setHealth(value)
    setOffline(false)
    if (!adjustmentPending.current && !adjustmentFailed.current) {
      setFilters(value.filters)
      setOriginal(value.original)
    }
  }, [cancel])

  useEffect(() => {
    const element = stage.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setStageSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const abort = new AbortController()
    let timer: number | undefined
    async function poll() {
      const version = healthVersion.current
      const adjustment = adjustmentVersion.current
      try {
        const next = await checked(await request('/health', { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]) }), isHealth)
        if (abort.signal.aborted || version !== healthVersion.current) return
        const current = healthRef.current
        applyHealth(current && adjustment !== adjustmentVersion.current ? { ...next, filters: current.filters, original: current.original } : next)
      } catch {
        if (!abort.signal.aborted && version === healthVersion.current) setOffline(true)
      } finally {
        if (!abort.signal.aborted) timer = window.setTimeout(() => void poll(), 450)
      }
    }
    void poll()
    return () => { abort.abort(); window.clearTimeout(timer) }
  }, [applyHealth, retry])

  useEffect(() => {
    const abort = new AbortController()
    let timer: number | undefined
    let lastFrameAt = performance.now()
    let lastGeneration: string | undefined
    let lastFrame: number | undefined
    async function poll() {
      try {
        const current = healthRef.current
        if (!current || current.sourceState === 'disconnected' || current.sourceState === 'reconnecting') return
        if (selectionRef.current) { lastFrameAt = performance.now(); return }
        if (lastGeneration !== current.generation) {
          lastGeneration = current.generation
          lastFrame = undefined
          lastFrameAt = performance.now()
        }
        const response = await request('/preview', { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]) })
        if (response.status !== 204) {
          const info = header(response)
          if (!record(info) || !isFrame(info) || typeof info.original !== 'boolean' || !count(info.revision)) throw new Error('Invalid preview header.')
          if (info.generation !== healthRef.current?.generation) return
          if (lastFrame !== info.frame) lastFrameAt = performance.now()
          lastFrame = info.frame
          const pixels = await response.arrayBuffer()
          if (pixels.byteLength !== info.width * info.height * 4) throw new Error('Invalid preview frame.')
          if (abort.signal.aborted || info.generation !== healthRef.current?.generation || selectionRef.current) return
          if (canvas.current && (info.original || info.revision >= minimumRevision.current)) {
            const previous = frame.current
            if (!previous || !sameFrame(previous, info) || previous.revision !== info.revision || previous.original !== info.original) {
              if (!previous || previous.width !== info.width || previous.height !== info.height) setDimensions({ width: info.width, height: info.height })
              paint(canvas.current, pixels, info.width, info.height)
              canvas.current.dataset.frame = String(info.frame)
              canvas.current.dataset.revision = String(info.revision)
              canvas.current.dataset.original = String(info.original)
              frame.current = { ...info, original: info.original, revision: info.revision }
            }
          }
        }
        if (!abort.signal.aborted) setPreviewFailed(healthRef.current?.sourceState !== 'paused' && performance.now() - lastFrameAt > 3500)
      } catch {
        if (!abort.signal.aborted && performance.now() - lastFrameAt > 3500) setPreviewFailed(true)
      } finally {
        if (!abort.signal.aborted) timer = window.setTimeout(() => void poll(), healthRef.current?.sourceState === 'live' ? 40 : 300)
      }
    }
    void poll()
    return () => { abort.abort(); window.clearTimeout(timer) }
  }, [retry])

  useEffect(() => () => window.clearTimeout(adjustmentTimer.current), [])

  function changeFilters(next: Filters, bypass: boolean) {
    setFilters(next)
    setOriginal(bypass)
    setAdjustmentError('')
    adjustmentFailed.current = false
    adjustmentPending.current = true
    const version = ++adjustmentVersion.current
    window.clearTimeout(adjustmentTimer.current)
    adjustmentTimer.current = window.setTimeout(() => {
      adjustmentQueue.current = adjustmentQueue.current.then(async () => {
      if (version !== adjustmentVersion.current) return
      try {
        const response = await mutation('/filters', { filters: next, original: bypass }, 'PATCH')
        const data: unknown = await response.json()
        if (!record(data) || !isFilters(data.filters) || typeof data.original !== 'boolean' || !count(data.revision)) throw new Error('Invalid adjustment receipt.')
        minimumRevision.current = data.revision
        healthVersion.current++
        if (healthRef.current) healthRef.current = { ...healthRef.current, filters: data.filters, original: data.original }
      } catch (reason) {
        if (version !== adjustmentVersion.current) return
        adjustmentFailed.current = true
        setAdjustmentError(message(reason, 'Adjustments could not be applied.'))
      } finally {
        if (version === adjustmentVersion.current) adjustmentPending.current = false
      }
      })
    }, 70)
  }

  const recordState = health?.recorder ?? { phase: 'idle' }
  const active = recorderActive(recordState)
  const status: SourceState = offline || previewFailed ? 'disconnected' : (health?.sourceState === 'live' && !dimensions ? 'starting' : health?.sourceState ?? 'starting')
  const selectable = Boolean(dimensions && (status === 'live' || status === 'paused'))
  const aiReady = Boolean(health && 'onnx_ready' in health && health.onnx_ready === true)
  const mode: ZoomMode = ai && aiReady ? 'mfsr_ai' : multi ? 'multi' : 'single'

  function start(box?: Box) {
    const info = frame.current
    if (!info || !selectable || info.generation !== healthRef.current?.generation) return false
    cancel()
    const cached = latestPin.current
    const pin = cached && sameFrame(cached.info, info) && cached.expires > performance.now() ? cached.pin
      : mutation('/pin', { generation: info.generation, frame: info.frame }).then(async response => {
      const data: unknown = await response.json()
      if (!record(data) || !isToken(data.token)) throw new Error('Invalid frame pin.')
      return data.token
    }).catch((reason: unknown) => {
      if (latestPin.current?.pin === pin) latestPin.current = undefined
      if (selectionRef.current?.pin === pin) {
        cancel(Boolean(document.activeElement?.closest('.selection-tools')))
        setError(message(reason, 'Could not pin this frame.'))
      }
      return null
    })
    if (pin !== cached?.pin) latestPin.current = { info, pin, expires: performance.now() + 1000 }
    updateSelection({ info, pin, box: box ?? clampBox({ x: info.width / 2 - 48, y: info.height / 2 - 32, width: 96, height: 64 }, info.width, info.height) })
    return true
  }

  async function inspect(value: Selection, moveFocus = false, requestedScale = scale, requestedMode = mode) {
    const version = ++zoomVersion.current
    setPending(true)
    setError('')
    try {
      const token = await value.pin
      if (!token || version !== zoomVersion.current) return
      const response = await mutation('/zoom/enhance', { token, key: { generation: value.info.generation, frame: value.info.frame }, box: value.box, mode: requestedMode, scale: requestedScale })
      const meta = header(response)
      if (!record(meta) || !isFrame(meta) || !isCrop(meta.box, meta) || meta.scale !== requestedScale || !sameFrame(meta, value.info)
        || !count(meta.framesUsed) || meta.framesUsed < 1 || meta.framesUsed > 8 || !isToken(meta.resultId)) {
        throw new Error('Zoom response did not match the selected frame.')
      }
      const pixels = await response.arrayBuffer()
      const split = meta.box.width * meta.box.height * requestedScale ** 2 * 4
      if (pixels.byteLength !== split * 2) throw new Error('Incomplete comparison.')
      if (version !== zoomVersion.current) return
      setComparison({ selection: value, box: meta.box, scale: requestedScale, original: pixels.slice(0, split), enhanced: pixels.slice(split),
        framesUsed: meta.framesUsed, resultId: meta.resultId, mode: requestedMode,
        ...(bounded(meta.processingMs, 0, Number.MAX_SAFE_INTEGER) ? { processingMs: meta.processingMs } : {}) })
      updateSelection(null)
      if (moveFocus) inspectHeading.current?.focus({ preventScroll: true })
    } catch (reason) {
      if (version === zoomVersion.current) setError(message(reason, 'Could not enhance the selection.'))
    } finally {
      if (version === zoomVersion.current) setPending(false)
    }
  }

  function refreshComparison(nextScale: Scale, nextMode: ZoomMode) {
    if (comparison && !selection && selectable) void inspect(comparison.selection, false, nextScale, nextMode)
  }

  async function saveSnapshot(value: Comparison) {
    setSave({ id: value.resultId, state: 'saving' })
    try {
      await checked(await mutation('/snapshots/save', { resultId: value.resultId }), isSnapshotItem)
      setSave({ id: value.resultId, state: 'saved' })
    } catch (reason) {
      setSave({ id: value.resultId, state: 'failed', message: message(reason, 'Could not save the snapshot.') })
    }
  }

  function point(event: PointerEvent<HTMLDivElement>, info: FrameInfo, insideOnly = false) {
    const bounds = event.currentTarget.getBoundingClientRect()
    const image = fit(bounds.width, bounds.height, info.width, info.height)
    const local = { x: event.clientX - bounds.left, y: event.clientY - bounds.top }
    if (insideOnly && (local.x < image.x || local.x >= image.x + image.width || local.y < image.y || local.y >= image.y + image.height)) return
    return sourcePoint(local, image, info.width, info.height)
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    const info = frame.current
    if (event.button !== 0 || !event.isPrimary || pending || !info) return
    const from = point(event, info, true)
    if (!from || !start(dragBox(from, from, info.width, info.height))) return
    event.currentTarget.focus({ preventScroll: true })
    drag.current = { pointerId: event.pointerId, anchor: from }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const value = selectionRef.current
    const activeDrag = drag.current
    if (!value || !activeDrag || activeDrag.pointerId !== event.pointerId) return
    const end = point(event, value.info)
    if (end) updateSelection({ ...value, box: dragBox(activeDrag.anchor, end, value.info.width, value.info.height) })
  }

  function pointerUp(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId !== event.pointerId) return
    pointerMove(event)
    drag.current = null
    const value = selectionRef.current
    if (value && value.box.width >= 2 && value.box.height >= 2) void inspect(value)
    else cancel()
  }

  function pointerCancel(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId === event.pointerId) cancel()
  }

  function selectionKey(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape' && selection) {
      event.preventDefault()
      cancel(true)
      return
    }
    if (event.target !== stage.current || pending) return
    if (event.key === 'Enter') {
      event.preventDefault()
      if (selection) void inspect(selection, true)
      else start()
    }
    if (!selection) return
    const nudge = event.shiftKey ? 10 : 1
    const delta = { x: event.key === 'ArrowLeft' ? -nudge : event.key === 'ArrowRight' ? nudge : 0,
      y: event.key === 'ArrowUp' ? -nudge : event.key === 'ArrowDown' ? nudge : 0 }
    if (delta.x || delta.y) {
      event.preventDefault()
      const { info, box } = selection
      updateSelection({ ...selection, box: clampBox({ ...box, x: box.x + delta.x, y: box.y + delta.y }, info.width, info.height) })
    }
  }

  async function playback(action: 'pause' | 'resume' | 'seek') {
    if (playbackBusy) return
    setPlaybackBusy(true)
    setSourceError('')
    if (action === 'seek') cancel()
    try {
      const value = await checked(await mutation('/sources/playback', { action, ...(action === 'seek' ? { seconds: Number(seek) } : {}) }), isHealth)
      healthVersion.current++
      applyHealth(value)
    } catch (reason) {
      setSourceError(message(reason, 'Could not change playback.'))
    } finally { setPlaybackBusy(false) }
  }

  async function recording(action: 'start' | 'stop') {
    if (recordBusy) return
    setRecordBusy(true)
    setRecordError('')
    try {
      const value = await checked(await mutation(`/recording/${action}`, {}), isRecorderState)
      if (healthRef.current) {
        healthVersion.current++
        applyHealth({ ...healthRef.current, recorder: value })
      }
    } catch (reason) {
      setRecordError(message(reason, 'Could not update recording.'))
    } finally { setRecordBusy(false) }
  }

  const image = dimensions && fit(stageSize.width, stageSize.height, dimensions.width, dimensions.height)
  const saved = save?.id === comparison?.resultId ? save : undefined
  const playbackLocked = playbackBusy || active || recordBusy
  return <main aria-labelledby="live-title">
    <div className="intro">
      <div><h1 id="live-title" tabIndex={-1}>Live workspace</h1><p>Adjust the feed and inspect a detail from the source frame.</p></div>
      <div className="source-control">
        <div className="source-status" role="status"><span className={`status-dot ${status}`} aria-hidden="true" /><span className="source-name">{health?.source ?? 'Video source'}</span>
          <span className="status-state">{statusLabels[status]}</span></div>
        <button ref={returnTo} type="button" disabled={active || recordBusy || playbackBusy} onClick={() => { setSourceError(''); setOpening(true) }}>Change source</button>
      </div>
    </div>
    <div className="workspace">
      <section className="stage-panel" aria-labelledby="stage-title" onKeyDown={selectionKey}>
        <div className="panel-bar preview-bar"><h2 id="stage-title">Live preview</h2>
          <div className="switcher" role="group" aria-label="Preview mode">
            <button type="button" aria-pressed={!original} disabled={!health || offline} onClick={() => changeFilters(filters, false)}>Enhanced</button>
            <button type="button" aria-pressed={original} disabled={!health || offline} onClick={() => changeFilters(filters, true)}>Original</button>
          </div>
        </div>
        <div className="stage" ref={stage} tabIndex={0} aria-label="Video selection area" aria-describedby="stage-hint"
          onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerCancel} onLostPointerCapture={pointerCancel}>
          <div className="stage-image" style={image ? { left: image.x, top: image.y, width: image.width, height: image.height } : undefined}>
            <canvas ref={canvas} aria-label="Live video frame" />
            {selection && <div className="selection" style={{
              left: `${100 * selection.box.x / selection.info.width}%`, top: `${100 * selection.box.y / selection.info.height}%`,
              width: `${100 * selection.box.width / selection.info.width}%`, height: `${100 * selection.box.height / selection.info.height}%`,
            }}><span>{selection.box.width} × {selection.box.height}</span></div>}
          </div>
          {status !== 'live' && status !== 'paused' && <p className="stage-message">{status === 'reconnecting' ? 'Stream interrupted. Reconnecting…' : status === 'starting' ? 'Opening video feed…' : 'Feed disconnected'}</p>}
        </div>
        <div className="stage-actions">
          <span id="stage-hint">{selection ? `Frame ${selection.info.frame} pinned` : 'Drag a box on the video to inspect.'}</span>
          {status === 'disconnected'
            ? <button type="button" onClick={() => { setPreviewFailed(false); setRetry(value => value + 1) }}>Retry feed</button>
            : <button type="button" disabled={!selectable || Boolean(selection)} onClick={() => { if (start()) stage.current?.focus() }}>Select detail</button>}
        </div>
        {health?.kind === 'file' && <div className="playback-controls">
          <button type="button" disabled={playbackLocked || !selectable} onClick={() => void playback(status === 'paused' ? 'resume' : 'pause')}>
            {status === 'paused' ? 'Resume playback' : 'Pause playback'}</button>
          <form className="inline-actions" onSubmit={event => { event.preventDefault(); void playback('seek') }}>
            <label className="seek-label">Seek to (seconds)<input type="number" min="0" max="86400" step="any" required disabled={playbackLocked || offline}
              value={seek} onChange={event => setSeek(event.currentTarget.value)} /></label>
            <button type="submit" disabled={playbackLocked || offline}>Seek</button>
          </form>
        </div>}
        {(sourceError || (status === 'disconnected' && health?.sourceError)) && <p className="stage-error error" role="alert">{sourceError || health?.sourceError}</p>}
        {selection && !drag.current && <div className="selection-tools">
          <div className="fields">
            {([['x', 'X'], ['y', 'Y'], ['width', 'Width'], ['height', 'Height']] satisfies [keyof Box, string][]).map(([key, label]) =>
              <label key={key}>{label}<input type="number" aria-label={label} min={key === 'width' || key === 'height' ? 1 : 0}
                value={selection.box[key]} disabled={pending} onChange={event => {
                  const number = event.currentTarget.valueAsNumber
                  if (Number.isFinite(number)) updateSelection({ ...selection, box: clampBox({ ...selection.box, [key]: number }, selection.info.width, selection.info.height) })
                }} /></label>)}
          </div>
          <div className="selection-actions"><button type="button" onClick={() => cancel(true)}>Cancel</button>
            <button type="button" className="primary" disabled={pending} onClick={() => void inspect(selection, true)}>Inspect detail</button></div>
        </div>}
        <div className="adjustments">
          <div className="adjustment-title"><h2>Live adjustments</h2>
            <button type="button" className="text-button" disabled={!health || offline} onClick={() => changeFilters(defaults, false)}>Reset</button>
          </div>
          <div className="sliders">
            {controls.map(({ key, label, min, max, step }) => <label key={key}>
              <span>{label}<output aria-hidden="true">{filters[key].toFixed(2)}</output></span>
              <input type="range" aria-label={label} min={min} max={max} step={step} value={filters[key]} disabled={!health || offline || original}
                onChange={event => changeFilters({ ...filters, [key]: event.currentTarget.valueAsNumber }, false)} />
            </label>)}
          </div>
          {adjustmentError && <p className="stage-error error" role="alert">{adjustmentError} <button type="button" onClick={() => changeFilters(filters, original)}>Retry</button></p>}
        </div>
      </section>
      <aside className="workspace-side">
        <section className="inspector" aria-labelledby="inspector-title">
          <div className="panel-bar"><h2 id="inspector-title" tabIndex={-1} ref={inspectHeading}>Detail inspector</h2>
            <div className="switcher magnification" role="group" aria-label="Magnification">
              {([2, 3, 4] as const).map(value => <button type="button" key={value} aria-pressed={scale === value} disabled={pending} onClick={() => {
                if (value !== scale) { setScale(value); refreshComparison(value, mode) }
              }}>{value}×</button>)}
            </div>
          </div>
          <div className="inspector-mode inline-actions">
            <label className="check"><input type="checkbox" checked={mode === 'multi'} disabled={pending || mode === 'mfsr_ai'} onChange={event => {
              setMulti(event.currentTarget.checked); refreshComparison(scale, event.currentTarget.checked ? 'multi' : 'single')
            }} />Multi-frame</label>
            <label className="check" title={!aiReady ? 'Install a compatible ONNX model and CPU runtime to enable AI Zoom.' : undefined}>
              <input type="checkbox" checked={mode === 'mfsr_ai'} disabled={pending || !aiReady} aria-describedby={!aiReady ? 'ai-unavailable' : undefined} onChange={event => {
                setAi(event.currentTarget.checked); refreshComparison(scale, event.currentTarget.checked ? 'mfsr_ai' : multi ? 'multi' : 'single')
              }} />AI Zoom</label>
            {!aiReady && <span id="ai-unavailable" className="mode-note">Optional ONNX model unavailable</span>}
          </div>
          {comparison ? <div className="comparison">
            <div className="pair">
              <CropCanvas label="Original" box={comparison.box} scale={comparison.scale} pixels={comparison.original} />
              <CropCanvas label="Enhanced" box={comparison.box} scale={comparison.scale} pixels={comparison.enhanced} />
            </div>
            {comparison.mode === 'mfsr_ai' && <p className="ai-warning">AI Zoom can introduce details not present in the source. Compare against the original crop.</p>}
            <dl><div><dt>Method</dt><dd>{comparison.mode === 'mfsr_ai' ? 'AI enhancement' : comparison.framesUsed > 1 ? 'Multi-frame enhancement' : 'Single-frame enhancement'}</dd></div>
              <div><dt>Frames used</dt><dd>{comparison.framesUsed}{comparison.mode === 'multi' && comparison.framesUsed === 1 ? ' (single-frame fallback)' : ''}</dd></div>
              <div><dt>Source frame</dt><dd data-testid="inspected-frame">{comparison.selection.info.frame}</dd></div>
              <div><dt>Source crop</dt><dd>{comparison.box.width} × {comparison.box.height} px · {comparison.scale}×</dd></div>
              {comparison.processingMs !== undefined && <div><dt>Processing time</dt><dd>{comparison.processingMs.toFixed(1)} ms</dd></div>}</dl>
            <div className="snapshot-actions">
              <button type="button" className="primary" disabled={pending || save?.state === 'saving' || saved?.state === 'saved'} onClick={() => void saveSnapshot(comparison)}>
                {saved?.state === 'saving' ? 'Saving…' : saved?.state === 'saved' ? 'Snapshot saved' : 'Save snapshot'}</button>
              {saved?.state === 'saved' && <span role="status"><a href="#vault">View in Vault</a></span>}
            </div>
            {saved?.state === 'failed' && <p className="stage-error error" role="alert">{saved.message}</p>}
          </div> : <div className="empty"><div className="empty-mark" aria-hidden="true" /><strong>No detail selected</strong>
            <p>Drag a box or use Select detail to compare the original crop and enhanced result.</p></div>}
          {pending && <p className="inspector-message" role="status">Enhancing the pinned frame…</p>}
          {error && <p className="inspector-message error" role="alert">{error}</p>}
        </section>
        <section className="recorder" aria-labelledby="recorder-title">
          <div className="panel-bar"><h2 id="recorder-title">Recording</h2>
            <span className={`record-state ${recordState.phase}`} role="status">{({ idle: 'Idle', starting: 'Starting', recording: 'Recording', finalizing: 'Finalizing', failed: 'Failed' })[recordState.phase]}</span></div>
          <div className="record-body">
            <p>{health?.recordingCodec === 'mp4v' ? 'FFmpeg is unavailable. OpenCV records an MP4 you can download; in-browser playback may not work.' : 'Records enhanced video, even when the preview shows Original.'}</p>
            <div className="inline-actions">
              {active ? <button type="button" className="danger" disabled={recordBusy || recordState.phase === 'finalizing' || offline} onClick={() => void recording('stop')}>Stop recording</button>
                : <button type="button" disabled={status !== 'live' || recordBusy || playbackBusy} onClick={() => void recording('start')}>Start recording</button>}
              <a href="#vault/recordings">Open recordings</a>
            </div>
            {(recordError || recordState.error) && <p className="error" role="alert">{recordError || recordState.error}</p>}
          </div>
        </section>
      </aside>
    </div>
    {opening && <SourceConnector current={health?.kind ?? 'synthetic'} close={() => setOpening(false)} connected={value => {
      healthVersion.current++
      applyHealth(value)
      setSeek('0')
      setOpening(false)
      requestAnimationFrame(() => returnTo.current?.focus({ preventScroll: true }))
    }} />}
  </main>
}