import { useEffect, useRef, useState, type CSSProperties } from 'react'

export type DetailVariant = { label: 'CPU' | 'AI'; pixels: ArrayBuffer }

export function paint(canvas: HTMLCanvasElement, pixels: ArrayBuffer, width: number, height: number) {
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
  canvas.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0)
}

function CropCanvas({ label, width, height, pixels }: { label: string; width: number; height: number; pixels: ArrayBuffer }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (ref.current) paint(ref.current, pixels, width, height)
  }, [width, height, pixels])
  return <canvas ref={ref} aria-label={`${label} detail`} />
}

export function DetailComparison({ original, cpu, ai, width, height }: {
  original: ArrayBuffer; cpu: DetailVariant; ai: DetailVariant | undefined; width: number; height: number
}) {
  const wipeViewport = useRef<HTMLDivElement>(null)
  const [target, setTarget] = useState<'CPU' | 'AI'>()
  const [wipe, setWipe] = useState(false)
  const [position, setPosition] = useState(50)
  const [actualSize, setActualSize] = useState(false)
  const [pixelRatio, setPixelRatio] = useState(() => window.devicePixelRatio || 1)
  const variant = target === 'CPU' ? cpu : ai ?? cpu
  const style = {
    '--detail-width': `${width / pixelRatio}px`, '--detail-height': `${height / pixelRatio}px`,
    '--fitted-width': `${130 * width / height}px`, '--wipe-position': `${position}%`, aspectRatio: `${width} / ${height}`,
  } as CSSProperties

  useEffect(() => {
    if (!actualSize) return
    const sync = () => setPixelRatio(window.devicePixelRatio || 1)
    const query = window.matchMedia(`(resolution: ${pixelRatio}dppx)`)
    sync()
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [actualSize, pixelRatio])

  useEffect(() => {
    const viewport = wipeViewport.current
    if (!actualSize || !wipe || !viewport) return
    function syncWipe() {
      if (!viewport) return
      // In pixel view the slider splits the visible part of the crop, even while panning.
      const displayedWidth = Math.min(width / pixelRatio, viewport.clientWidth)
      viewport.style.setProperty('--wipe-edge', `${viewport.scrollLeft + displayedWidth * position / 100}px`)
    }
    const observer = new ResizeObserver(syncWipe)
    syncWipe()
    observer.observe(viewport)
    viewport.addEventListener('scroll', syncWipe, { passive: true })
    return () => {
      observer.disconnect()
      viewport.removeEventListener('scroll', syncWipe)
      viewport.style.removeProperty('--wipe-edge')
    }
  }, [actualSize, wipe, width, height, pixelRatio, position])

  function crop(label: string, pixels: ArrayBuffer) {
    return <CropCanvas label={label} pixels={pixels} width={width} height={height} />
  }

  function panel(label: string, pixels: ArrayBuffer) {
    return <figure>
      <div className="crop-viewport" role={actualSize ? 'region' : undefined} aria-label={actualSize ? `${label} pixels` : undefined} tabIndex={actualSize ? 0 : undefined}>
        <div className="crop-image" style={style}>{crop(label, pixels)}</div>
      </div>
      <figcaption>{label}</figcaption>
    </figure>
  }

  return <>
    <div className="comparison-tools">
      {ai && <div className="switcher" role="group" aria-label="Compare Original with">
        <button type="button" aria-pressed={variant.label === 'CPU'} onClick={() => setTarget('CPU')}>CPU</button>
        <button type="button" aria-pressed={variant.label === 'AI'} onClick={() => setTarget('AI')}>AI</button>
      </div>}
      <div className="switcher" role="group" aria-label="Comparison layout">
        <button type="button" aria-pressed={!wipe} onClick={() => setWipe(false)}>Side by side</button>
        <button type="button" aria-pressed={wipe} onClick={() => setWipe(true)}>Wipe</button>
      </div>
      <button type="button" aria-label="1:1 output pixels" aria-pressed={actualSize} className="pixel-toggle" onClick={() => setActualSize(value => !value)}>1:1</button>
    </div>
    <div className={actualSize ? 'actual-size' : undefined}>
      {wipe ? <figure>
        <div ref={wipeViewport} className="crop-viewport" role={actualSize ? 'region' : undefined} aria-label={actualSize ? 'Wipe pixels' : undefined} tabIndex={actualSize ? 0 : undefined}>
          <div className="crop-image wipe-image" style={style}>
            {crop(variant.label, variant.pixels)}
            <div className="wipe-original">{crop('Original', original)}</div>
            <span className="wipe-divider" aria-hidden="true" />
          </div>
        </div>
        <figcaption className="wipe-labels"><span>Original</span><span>{variant.label}</span></figcaption>
      </figure> : <div className="pair">{panel('Original', original)}{panel(variant.label, variant.pixels)}</div>}
    </div>
    {wipe && <input className="wipe-slider" type="range" aria-label="Wipe position" aria-valuetext={`${position}% Original`} min="0" max="100" value={position} onChange={event => setPosition(event.currentTarget.valueAsNumber)} />}
    {actualSize && <p className="pixel-note">One output pixel per screen pixel. Scroll to see more.</p>}
  </>
}