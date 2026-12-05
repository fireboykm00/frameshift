import { useEffect, useState } from 'react'
import { isVaultList, type VaultList } from '../../contracts/product.ts'
import { checked, message, mutation, request } from './api.ts'
import { Dialog } from './Dialog.tsx'
import { detailMethodLabel, recordingModeLabel, recordingStatsLabel } from './qualityLabels.ts'
import { ExpandIcon, SnapshotViewer, type SavedViewerImage } from './SnapshotViewer.tsx'

type Kind = 'snapshots' | 'recordings'
type ItemRef = { kind: Kind; id: string; source: string }
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function asset(kind: Kind, id: string, name: string) {
  return `/api/vault/${kind}/${id}/${name}`
}

function bytes(value: number) {
  if (value < 1024) return `${value} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  const power = Math.min(units.length, Math.floor(Math.log(value) / Math.log(1024)))
  return `${(value / 1024 ** power).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[power - 1]}`
}

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000)
  if (seconds < 1) return '<1 s'
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export function Vault({ initialTab }: { initialTab: Kind }) {
  const [kind, setKind] = useState<Kind>(initialTab)
  const [list, setList] = useState<VaultList>()
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [remove, setRemove] = useState<ItemRef>()
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [playing, setPlaying] = useState<ItemRef>()
  const [playError, setPlayError] = useState(false)
  const [viewing, setViewing] = useState<{ images: SavedViewerImage[]; initial: SavedViewerImage['name'] }>()
  const singular = remove?.kind === 'recordings' ? 'recording' : 'snapshot'

  useEffect(() => {
    const abort = new AbortController()
    void request('/vault', { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(6000)]) })
      .then(response => checked(response, isVaultList)).then(data => { if (!abort.signal.aborted) setList(data) })
      .catch((reason: unknown) => { if (!abort.signal.aborted) setLoadError(message(reason, 'Could not load the Vault.')) })
      .finally(() => { if (!abort.signal.aborted) setLoading(false) })
    return () => abort.abort()
  }, [revision])

  function refresh() {
    setLoading(true)
    setLoadError('')
    setRevision(value => value + 1)
  }

  async function confirmDelete() {
    if (!remove || deleting) return
    setDeleting(true)
    setDeleteError('')
    try {
      await mutation(`/vault/${remove.kind}/${remove.id}`, undefined, 'DELETE')
      setList(previous => previous && (remove.kind === 'snapshots'
        ? { ...previous, snapshots: previous.snapshots.filter(item => item.id !== remove.id) }
        : { ...previous, recordings: previous.recordings.filter(item => item.id !== remove.id) }))
      setRemove(undefined)
      setNotice(remove.kind === 'snapshots' ? 'Snapshot deleted.' : 'Recording deleted.')
      requestAnimationFrame(() => document.getElementById('vault-title')?.focus({ preventScroll: true }))
      refresh()
    } catch (reason) {
      setDeleteError(message(reason, 'Could not delete this item.'))
    } finally {
      setDeleting(false)
    }
  }

  function askToDelete(item: ItemRef) {
    setDeleteError('')
    setRemove(item)
  }

  return <main className="vault" aria-labelledby="vault-title">
    <div className="intro">
      <div><h1 id="vault-title" tabIndex={-1}>Recordings vault</h1><p>Review saved comparisons and video recorded on this device.</p></div>
      {list && <div className="storage">
        <div><strong>Local storage</strong><span>{bytes(list.usedBytes)} / {bytes(list.quotaBytes)}</span></div>
        {list.quotaBytes > 0 && <progress aria-label="Vault storage used" max={list.quotaBytes} value={list.usedBytes} />}
      </div>}
    </div>
    <section className="vault-panel" aria-labelledby="vault-list-title" aria-busy={loading}>
      <div className="panel-bar vault-toolbar">
        <div className="switcher" role="group" aria-label="Saved media type">
          <button aria-pressed={kind === 'snapshots'} onClick={() => { setKind('snapshots'); setNotice('') }}>Snapshots{list && <span className="count" aria-hidden="true">{list.snapshots.length}</span>}</button>
          <button aria-pressed={kind === 'recordings'} onClick={() => { setKind('recordings'); setNotice('') }}>Recordings{list && <span className="count" aria-hidden="true">{list.recordings.length}</span>}</button>
        </div>
        <button type="button" disabled={loading} onClick={refresh}>Refresh</button>
      </div>
      <div className="vault-section-heading">
        <h2 id="vault-list-title">{kind === 'snapshots' ? 'Detail snapshots' : 'Saved recordings'}</h2>
        <p>{kind === 'snapshots' ? 'Compare the original with Studio Look. CPU, AI and raw files are available to download where saved.' : 'Play or download saved MP4 segments. Recording mode is independent of the live preview.'}</p>
      </div>
      {notice && <p className="vault-message" role="status">{notice}</p>}
      {loadError && <p className="vault-message error" role="alert">{loadError} Use Refresh to try again.</p>}
      {!list && loading && <p className="vault-message" role="status">Loading saved media…</p>}
      {list && list[kind].length === 0 && !loadError && <div className="empty vault-empty">
        <strong>{kind === 'snapshots' ? 'No snapshots saved yet' : 'No recordings saved yet'}</strong>
        <p>{kind === 'snapshots' ? 'Inspect a detail in Live, then save the comparison here.' : 'Start a recording in Live. Finished segments appear here.'}</p>
        <a className="link-button" href="#live">Go to Live</a>
      </div>}
      {kind === 'snapshots' && list && list.snapshots.length > 0 && <div className="snapshot-list">
        {list.snapshots.map(item => {
          const enhancedLabel = item.aiAsset || item.method ? 'CPU' : item.aiUsed ? 'AI (legacy)' : 'Enhanced'
          const versions: SavedViewerImage[] = [
            { name: 'Original', url: asset(kind, item.id, 'original_preview.png') },
            { name: enhancedLabel, url: asset(kind, item.id, 'enhanced.png') },
            ...(item.aiAsset ? [{ name: 'AI', url: asset(kind, item.id, 'ai.png') } as const] : []),
            ...(item.studioPreset ? [{ name: 'Studio Look', url: asset(kind, item.id, 'studio.png') } as const] : []),
          ]
          const images = item.studioPreset ? versions.filter(version => version.name === 'Original' || version.name === 'Studio Look') : versions
          return <article key={item.id} className="snapshot-row">
           <div className={`pair vault-pair${images.length === 3 ? ' vault-three' : ''}`}>
             {images.map(({ name, url }) => <figure key={name}>
               <button className="snapshot-trigger" type="button" aria-label={`Open ${name} snapshot in viewer`}
                 onClick={event => { event.currentTarget.focus({ preventScroll: true }); setViewing({ images: versions, initial: name }) }}>
                 <img loading="lazy" src={url} alt={`${name} detail`} /><span className="snapshot-expand"><ExpandIcon /></span>
               </button><figcaption>{name}</figcaption>
            </figure>)}
          </div>
          <div className="snapshot-info">
            <h3>{item.source}</h3>
            <p><time dateTime={new Date(item.createdAt).toISOString()}>{date.format(item.createdAt)}</time> · Frame {item.frame.frame}</p>
            <p className="snapshot-facts">{item.box.width} × {item.box.height} px · {item.scale}× · {item.framesUsed} {item.framesUsed === 1 ? 'frame' : 'frames'} used · {bytes(item.sizeBytes)}</p>
             {item.method && <p>CPU method: {detailMethodLabel(item.method)}</p>}
             {item.studioPreset && <p><strong>Studio Look</strong> · Creative color edit</p>}
            {item.modelSha256 && <details className="model-hash"><summary>Model SHA-256</summary><code>{item.modelSha256}</code></details>}
            {(item.aiAsset || item.aiUsed) && <p className="ai-warning">AI Zoom can introduce details not present in the source.</p>}
            <div className="asset-actions">
               {item.studioPreset && <a className="link-button" href={`${asset(kind, item.id, 'studio.png')}?download=1`}>Download Studio PNG</a>}
              <a href={`${asset(kind, item.id, 'raw_crop.png')}?download=1`}>Raw crop</a>
              <a href={`${asset(kind, item.id, 'enhanced.png')}?download=1`}>{enhancedLabel} crop</a>
              {item.aiAsset && <a href={`${asset(kind, item.id, 'ai.png')}?download=1`}>AI crop</a>}
              <a href={asset(kind, item.id, 'meta.json')} target="_blank" rel="noreferrer">Metadata</a>
              <button className="danger-quiet" onClick={() => askToDelete({ kind, id: item.id, source: item.source })}>Delete</button>
            </div>
          </div>
        </article>})}
      </div>}
      {kind === 'recordings' && list && list.recordings.length > 0 && <div role="region" aria-label="Saved recording segments" tabIndex={0} className="recordings-scroll">
        <table>
          <thead><tr><th scope="col">Recorded</th><th scope="col">Source</th><th scope="col">Mode</th><th scope="col">Duration</th><th scope="col">Size</th><th scope="col">Actions</th></tr></thead>
          <tbody>{list.recordings.map(item => <tr key={item.id}>
            <td><time dateTime={new Date(item.createdAt).toISOString()}>{date.format(item.createdAt)}</time></td>
            <td>{item.source}</td><td>{item.mode ? recordingModeLabel(item.mode) : 'Unknown'}</td>
            <td>{duration(item.durationMs)}{recordingStatsLabel(item) && <small className="recording-stats">{recordingStatsLabel(item)}</small>}</td><td>{bytes(item.sizeBytes)}</td>
            <td><div className="inline-actions">
              <button onClick={() => { setPlayError(false); setPlaying({ kind, id: item.id, source: item.source }) }}>Play</button>
              <a className="link-button" href={`${asset(kind, item.id, 'recording.mp4')}?download=1`}>Download MP4</a>
              <button className="danger-quiet" onClick={() => askToDelete({ kind, id: item.id, source: item.source })}>Delete</button>
            </div></td>
          </tr>)}</tbody>
        </table>
      </div>}
    </section>
    {viewing && <SnapshotViewer {...viewing} close={() => setViewing(undefined)} />}
    {remove && <Dialog title={`Delete ${singular}?`} busy={deleting} close={() => setRemove(undefined)}>
      <div className="dialog-body"><p>The {singular} from <strong>{remove.source}</strong> will be permanently removed from local storage.</p>
        {deleteError && <p className="error" role="alert">{deleteError}</p>}</div>
      <div className="dialog-footer inline-actions">
        <button type="button" disabled={deleting} onClick={() => setRemove(undefined)}>Cancel</button>
        <button type="button" className="danger" disabled={deleting} onClick={() => void confirmDelete()}>{deleting ? 'Deleting…' : `Delete ${singular}`}</button>
      </div>
    </Dialog>}
    {playing && <Dialog title="Play recording" close={() => setPlaying(undefined)}>
      <div className="dialog-body playback-dialog"><p>{playing.source}</p>
        <video controls playsInline preload="metadata" aria-label="Saved recording" src={asset('recordings', playing.id, 'recording.mp4')} onError={() => setPlayError(true)} />
        {playError && <p className="error" role="alert">This recording could not play here. Try downloading the MP4.</p>}
      </div>
      <div className="dialog-footer inline-actions">
        <a className="link-button" href={`${asset('recordings', playing.id, 'recording.mp4')}?download=1`}>Download MP4</a>
        <button onClick={() => setPlaying(undefined)}>Close</button>
      </div>
    </Dialog>}
  </main>
}