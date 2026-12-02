import { useEffect, useRef, useState, type FormEvent } from 'react'
import { isToken, record } from '../../contracts/index.ts'
import { isHealth, isSourceDevices, label, type ProductHealth, type SourceDevices, type SourceKind } from '../../contracts/product.ts'
import { checked, message, mutation, request } from './api.ts'
import { Dialog } from './Dialog.tsx'

const options = [
  ['synthetic', 'Synthetic demo'], ['usb', 'USB camera'], ['network', 'Network stream'], ['file', 'Video file'],
] as const

export function SourceConnector({ current, close, connected }: {
  current: SourceKind; close: () => void; connected: (value: ProductHealth) => void
}) {
  const [kind, setKind] = useState<SourceKind>(current)
  const [devices, setDevices] = useState<SourceDevices>()
  const [deviceError, setDeviceError] = useState('')
  const [scan, setScan] = useState(0)
  const [camera, setCamera] = useState('')
  const [address, setAddress] = useState('')
  const [file, setFile] = useState<File>()
  const uploaded = useRef<{ file: File; id: string } | undefined>(undefined)
  const [loop, setLoop] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    const abort = new AbortController()
    void request('/sources/devices', { signal: abort.signal }).then(response => checked(response, isSourceDevices)).then(value => {
      if (abort.signal.aborted) return
      setDevices(value)
      setCamera(previous => value.cameras.some(item => item.id === previous) ? previous : value.cameras[0]?.id ?? '')
    }).catch((reason: unknown) => { if (!abort.signal.aborted) setDeviceError(message(reason, 'Could not check media support.')) })
    return () => abort.abort()
  }, [scan])

  function refresh() {
    setDevices(undefined)
    setDeviceError('')
    setScan(value => value + 1)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || (kind === 'usb' && !camera)) return
    setError('')
    try {
      let target = kind === 'usb' ? camera : address.trim()
      if (kind === 'file') {
        if (!file) throw new Error('Choose a video file first.')
        if (file.size === 0 || file.size > 512 * 1024 * 1024) throw new Error('Choose a non-empty video up to 512 MiB.')
        if (uploaded.current?.file !== file) {
          setBusy('Uploading video…')
          const response = await request('/sources/upload', { method: 'POST', headers: {
            'Content-Type': 'application/octet-stream', 'X-FrameShift-Request': '1', 'X-Filename': encodeURIComponent(file.name),
          }, body: file })
          const data: unknown = await response.json()
          if (!record(data) || !isToken(data.id) || !label(data.label)) throw new Error('Invalid upload receipt.')
          uploaded.current = { file, id: data.id }
        }
        target = uploaded.current.id
      }
      setBusy('Connecting to source…')
      const data = kind === 'synthetic' ? { kind } : kind === 'file' ? { kind, target, loop } : { kind, target }
      connected(await checked(await mutation('/sources/connect', data), isHealth))
    } catch (reason) {
      setError(message(reason, 'Could not connect to that source.'))
    } finally {
      setBusy('')
    }
  }

  const unavailable = kind === 'usb' && !devices
  return <Dialog title="Connect a source" busy={Boolean(busy)} close={close}>
    <form onSubmit={event => void submit(event)}>
      <p className="dialog-intro">Choose what plays in the live workspace.</p>
      <fieldset className="source-options" disabled={Boolean(busy)}>
        <legend className="sr-only">Source type</legend>
        {options.map(([value, name]) => <label key={value}>
          <input type="radio" name="source-kind" checked={value === kind} onChange={() => { setKind(value); setError('') }} />
          <span>{name}</span>
        </label>)}
      </fieldset>
      <div className="source-fields">
        {unavailable ? deviceError ? <div className="inline-actions"><p className="error" role="alert">{deviceError}</p><button type="button" onClick={refresh}>Retry</button></div>
          : <p role="status" className="hint">Scanning for Linux cameras…</p>
          : kind === 'synthetic' ? <div className="hint"><strong>Synthetic Night Demo</strong><p>A built-in, low-light scene for trying the live adjustments and detail inspector without a camera.</p></div>
          : kind === 'usb' ? <>
            {devices?.cameras.length ? <label className="field">Local camera
              <select value={camera} disabled={Boolean(busy)} onChange={event => setCamera(event.currentTarget.value)}>
                {devices.cameras.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select></label> : <p className="hint">No local cameras detected. Connect a USB or virtual camera, then scan again.</p>}
            <button type="button" disabled={Boolean(busy)} onClick={refresh}>Scan for cameras</button>
            <p className="field-help">Using Android over USB? Send the phone camera to a Linux V4L2 device with scrcpy, then scan again.</p>
          </> : kind === 'network' ? <label className="field">Stream URL
            <input type="url" aria-label="Stream URL" aria-describedby="stream-help" value={address} maxLength={512} required autoComplete="off" spellCheck={false} disabled={Boolean(busy)}
              placeholder="rtsp://camera.local/stream" onChange={event => setAddress(event.currentTarget.value)} />
            <span className="field-help" id="stream-help">Use a reachable RTSP, HTTP, or HTTPS video stream. For Android over Wi-Fi, paste the camera app’s direct video URL.</span>
          </label> : <>
            <label className="field file-field">Video file to upload
              <input type="file" aria-label="Video file to upload" aria-describedby="file-help" accept=".mp4,.m4v,.mov,.mkv,.webm,.avi" disabled={Boolean(busy)}
                onChange={event => { setFile(event.currentTarget.files?.[0]); setError('') }} />
              {file && <span className="field-help">Selected: {file.name}</span>}
              <span className="field-help" id="file-help">MP4, M4V, MOV, MKV, WebM, or AVI · up to 512 MiB</span>
            </label>
            <label className="check"><input type="checkbox" checked={loop} disabled={Boolean(busy)} onChange={event => setLoop(event.currentTarget.checked)} />Loop playback</label>
          </>}
        {busy && <p role="status" className="field-help">{busy}</p>}
        {error && <p role="alert" className="error">{error}</p>}
      </div>
      <div className="dialog-footer">
        <p>Changing sources resets the live frame buffer.</p>
        <div className="inline-actions">
          <button type="button" disabled={Boolean(busy)} onClick={close}>Cancel</button>
          <button type="submit" className="primary" disabled={Boolean(busy) || unavailable || (kind === 'usb' && !camera)
            || (kind === 'network' && !address.trim()) || (kind === 'file' && !file)}>Connect source</button>
        </div>
      </div>
    </form>
  </Dialog>
}