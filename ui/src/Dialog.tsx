import { useEffect, useRef, type ReactNode } from 'react'

export function Dialog({ title, busy, close, children }: {
  title: string; busy?: boolean; close: () => void; children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    const opener = document.activeElement
    dialog?.showModal()
    return () => {
      dialog?.close()
      if (opener instanceof HTMLElement && opener.isConnected && !opener.matches(':disabled')) opener.focus()
    }
  }, [])
  return <dialog ref={ref} className="dialog" aria-labelledby="dialog-title" aria-busy={busy}
    onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <div className="dialog-heading"><h2 id="dialog-title">{title}</h2></div>{children}
  </dialog>
}