import { useEffect, useRef, useState, type FormEvent } from 'react'
import { isToken, record } from '../../contracts/index.ts'
import { isHealth, label, type ProductHealth } from '../../contracts/product.ts'
import { checked, message, mutation, request } from './api.ts'
import { cameraError, cameraProblem, openCamera, type BrowserCamera } from './browserCamera.ts'
import { Dialog } from './Dialog.tsx'

export type Choice = 'browser' | 'file' | 'network'
export const sourceNames = { browser: 'This device’s camera', file: 'Video file', network: 'Network camera' }

export function SourceIcon({ kind }: { kind: Choice }) {
  return <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {kind === 'browser' ? <><rect x="3" y="6" width="13" height="12" rx="2" /><path d="m16 10 5-3v10l-5-3" /></>
      : kind === 'file' ? <><path d="M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" /><path d="M14 3v5h5m-9 3v6l5-3Z" /></>
        : <><path d="M3 9a14 14 0 0 1 18 0M6 12a9 9 0 0 1 12 0m-9 3a4.5 4.5 0 0 1 6 0" /><circle cx="12" cy="19" r=".75" fill="currentColor" /></>}
  </svg>
}

export function SourceConnector({ initial, close, connected }: {
  initial: Choice; close: () => void; connected: (value: ProductHealth, camera?: BrowserCamera) => void
}) {
  const [kind, setKind] = useState(initial)
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([])
  const [device, setDevice] = useState('')
  const [address, setAddress] = useState('')
  const [file, setFile] = useState<File>()
  const uploaded = useRef<{ file: File; id: string } | undefined>(undefined)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const operation = useRef<AbortController>(undefined)
  useEffect(() => () => operation.current?.abort(), [])

  useEffect(() => {
    if (kind !== 'browser' || cameraProblem()) return
    let ignore = false
    void navigator.mediaDevices.enumerateDevices().then(devices => {
      if (!ignore) setCameras(devices.filter(device => device.kind === 'videoinput' && device.deviceId && device.label))
    }).catch(() => {})
    return () => { ignore = true }
  }, [kind])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (operation.current) return
    setError('')
    const abort = new AbortController()
    operation.current = abort
    try {
      if (kind === 'browser') {
        setBusy('Waiting for your camera…')
        const camera = await openCamera(device, abort.signal)
        if (abort.signal.aborted) camera.stop()
        else connected(camera.health, camera)
        return
      }
      let target = address.trim()
      if (kind === 'file') {
        if (!file || !file.size || file.size > 512 * 1024 * 1024) throw new Error('Choose a non-empty video up to 512 MB.')
        if (uploaded.current?.file !== file) {
          setBusy('Uploading video…')
          const response = await request('/sources/upload', { method: 'POST', headers: {
            'Content-Type': 'application/octet-stream', 'X-FrameShift-Request': '1', 'X-Filename': encodeURIComponent(file.name),
          }, body: file, signal: abort.signal })
          const data: unknown = await response.json()
          if (!record(data) || !isToken(data.id) || !label(data.label)) throw new Error('Could not open the upload. Try again.')
          uploaded.current = { file, id: data.id }
        }
        target = uploaded.current.id
      }
      setBusy(kind === 'file' ? 'Opening video…' : 'Connecting to camera…')
      connected(await checked(await mutation('/sources/connect', { kind, target }, 'POST', abort.signal), isHealth))
    } catch (reason) {
      if (!abort.signal.aborted) setError(kind === 'browser' ? cameraError(reason) : message(reason, 'Could not connect. Try again.'))
    } finally {
      operation.current = undefined
      if (!abort.signal.aborted) setBusy('')
    }
  }

  const problem = kind === 'browser' ? cameraProblem() : ''
  const action = kind === 'browser' ? 'Turn on camera' : kind === 'file' ? 'Open video' : 'Connect camera'
  return <Dialog title="Choose a source" busy={Boolean(busy)} close={close}>
    <form onSubmit={event => void submit(event)}>
      <fieldset className="source-options" disabled={Boolean(busy)}>
        <legend className="sr-only">Source type</legend>
        {(Object.keys(sourceNames) as Choice[]).map(value => <label key={value}>
          <input type="radio" name="source-kind" checked={value === kind} onChange={() => { setKind(value); setError('') }} />
          <span>{value === 'browser' ? 'Device camera' : sourceNames[value]}</span>
        </label>)}
      </fieldset>
      <div className="source-fields">
        {kind === 'browser' ? <>
          <p className={problem ? 'error' : 'hint'}>{problem || 'Use the camera on the device you’re holding or sitting at. Choose Allow if your browser asks. No sound is captured.'}</p>
          {cameras.length > 1 && <label className="field">Camera<select disabled={Boolean(busy)} value={device} onChange={event => setDevice(event.currentTarget.value)}>
            <option value="">Default camera</option>
            {cameras.map(item => <option key={item.deviceId} value={item.deviceId}>{item.label}</option>)}
          </select></label>}
          {!problem && <p className="field-help">Video is processed on this computer. Keep this tab open while using the camera.</p>}
        </> : kind === 'file' ? <>
          <label className="field file-field">Choose a video
            <input type="file" aria-describedby="file-help" accept=".mp4,.m4v,.mov,.mkv,.webm,.avi" disabled={Boolean(busy)}
              onChange={event => { setFile(event.currentTarget.files?.[0]); setError('') }} />
            <span className="field-help" id="file-help">MP4 is recommended. MOV, M4V, MKV, WebM and AVI are also accepted, up to 512 MB.</span>
          </label>
          <p className="field-help">The video plays on repeat. Save clips or snapshots to keep them in the Vault.</p>
        </> : <label className="field">Direct video address
              <input type="url" aria-describedby="stream-help" value={address} maxLength={2047} required autoComplete="off" spellCheck={false} disabled={Boolean(busy)}
                placeholder="rtsp://camera.local/stream" onChange={event => setAddress(event.currentTarget.value)} />
              <span className="field-help" id="stream-help">Copy the direct RTSP, HTTP or HTTPS video address from your camera app or settings, not its setup page. The computer running FrameShift must be able to reach it.</span>
            </label>}
        {busy && <p role="status" className="field-help">{busy}</p>}
        {error && <p role="alert" className="error">{error}</p>}
      </div>
      <div className="dialog-footer">
        <button type="button" disabled={Boolean(busy) && kind !== 'browser'} onClick={close}>Cancel</button>
        <button type="submit" className="primary" disabled={Boolean(busy || problem) || (kind === 'network' && !address.trim()) || (kind === 'file' && !file)}>{action}</button>
      </div>
    </form>
  </Dialog>
}