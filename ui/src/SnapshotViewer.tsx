import { useEffect, useId, useRef, useState } from 'react'
import { paint } from './pixels.ts'

type SnapshotName = 'Original' | 'CPU' | 'AI' | 'AI (legacy)' | 'Studio Look' | 'Enhanced'
export type SavedViewerImage = { name: SnapshotName; url: string }
export type ViewerImage = SavedViewerImage | { name: SnapshotName; pixels: ArrayBuffer; width: number; height: number }

export function ExpandIcon() {
  return <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d="M6 2.5H2.5V6m7.5-3.5h3.5V6m0 4v3.5H10m-4 0H2.5V10" />
  </svg>
}

function ViewerPhoto({ image }: { image: ViewerImage }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading')
  useEffect(() => {
    if ('pixels' in image && canvas.current) paint(canvas.current, image.pixels, image.width, image.height)
  }, [image])
  if ('pixels' in image) return <canvas ref={canvas} width={image.width} height={image.height} role="img" aria-label={image.name} />
  return <>
    {status === 'loading' && <p role="status">Loading image…</p>}
    {status === 'error' && <p role="alert">This image couldn’t be opened. Close the viewer and refresh the Vault.</p>}
    <img src={image.url} alt={image.name} hidden={status !== 'loaded'} draggable={false}
      onLoad={() => setStatus('loaded')} onError={() => setStatus('error')} />
  </>
}

export function SnapshotViewer({ images, initial, close }: {
  images: ViewerImage[]; initial: ViewerImage['name']; close: () => void
}) {
  const id = useId()
  const ref = useRef<HTMLDialogElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const [selected, setSelected] = useState(initial)
  const [fullscreen, setFullscreen] = useState(false)
  const [fullscreenError, setFullscreenError] = useState(false)
  const image = images.find(item => item.name === selected) ?? images[0]!

  useEffect(() => {
    const dialog = ref.current
    const content = surface.current
    if (!dialog || !content) return
    const opener = document.activeElement
    const sync = () => setFullscreen(document.fullscreenElement === content)
    dialog.showModal()
    closeButton.current?.focus({ preventScroll: true })
    document.addEventListener('fullscreenchange', sync)
    return () => {
      document.removeEventListener('fullscreenchange', sync)
      if (document.fullscreenElement === content) void document.exitFullscreen().catch(() => {})
      dialog.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])

  async function toggleFullscreen() {
    setFullscreenError(false)
    try {
      if (document.fullscreenElement === surface.current) await document.exitFullscreen()
      else await surface.current?.requestFullscreen()
    } catch {
      setFullscreenError(true)
    }
  }

  return <dialog ref={ref} className="snapshot-viewer" aria-labelledby={id} onCancel={event => { event.preventDefault(); close() }}>
    <div className="viewer-surface" ref={surface}>
      <header className="viewer-toolbar">
        <h2 id={id}>Snapshot viewer</h2>
        <div className="viewer-actions">
          {document.fullscreenEnabled && <button type="button" onClick={() => void toggleFullscreen()}>
            <ExpandIcon />{fullscreen ? 'Exit fullscreen' : 'Fullscreen'}</button>}
          <button ref={closeButton} type="button" onClick={close}>Close</button>
        </div>
        <div className="switcher viewer-variants" role="group" aria-label="Snapshot version">
          {images.map(item => <button key={item.name} type="button" aria-pressed={item.name === image.name}
            onClick={() => setSelected(item.name)}>{item.name}</button>)}
        </div>
      </header>
      {fullscreenError && <p className="viewer-notice" role="status">Browser fullscreen isn’t available here. You can still use this viewer.</p>}
      <div className="viewer-stage"><ViewerPhoto key={image.name} image={image} /></div>
      <footer className="viewer-caption">
        <strong>{image.name}</strong>
        {image.name === 'Studio Look' && <span>Creative color edit</span>}
        {(image.name === 'AI' || image.name === 'AI (legacy)') && <span>May introduce details not in the source</span>}
      </footer>
    </div>
  </dialog>
}