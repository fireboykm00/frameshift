import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Live } from './Live.tsx'
import { Vault } from './Vault.tsx'
import './style.css'

function route(): 'live' | 'snapshots' | 'recordings' {
  if (location.hash === '#vault/recordings') return 'recordings'
  if (location.hash === '#vault') return 'snapshots'
  return 'live'
}

function App() {
  const [page, setPage] = useState(route)
  const main = useRef<HTMLDivElement>(null)
  const previousPage = useRef(page)
  useEffect(() => {
    const onHashChange = () => setPage(route())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])
  useEffect(() => {
    document.title = `${page === 'live' ? 'Live workspace' : 'Recordings vault'} · FrameShift`
    if (previousPage.current !== page) main.current?.querySelector<HTMLHeadingElement>('h1:not([hidden] h1)')?.focus()
    previousPage.current = page
  }, [page])

  return <>
    <header className="shell-header">
      <div className="header-inner"><div className="brand"><span className="brand-mark" aria-hidden="true"><i /><i /></span>FrameShift</div>
        <nav className="workspace-nav" aria-label="Workspace">
          <a href="#live" aria-current={page === 'live' ? 'page' : undefined}>Live</a>
          <a href="#vault" aria-current={page !== 'live' ? 'page' : undefined}>Vault</a>
        </nav>
      </div>
    </header>
    <div ref={main}>
      <div hidden={page !== 'live'}><Live visible={page === 'live'} /></div>
      {page !== 'live' && <Vault key={page} initialTab={page} />}
    </div>
  </>
}

const root = document.getElementById('root')
if (!root) throw new Error('App root missing')
createRoot(root).render(<App />)