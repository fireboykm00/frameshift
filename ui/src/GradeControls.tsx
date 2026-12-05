import { useId, useState } from 'react'
import { adjustmentGroups, mainControls, mixerBands, mixerControls, type Control, type ProductFilters } from '../../contracts/product.ts'

type Props = { filters: ProductFilters; disabled: boolean; change: (filters: ProductFilters) => void }

function GradeControl({ control, filters, disabled, change }: Props & { control: Control }) {
  const id = useId()
  const { key, label, initial, min, max, step } = control
  const stored = filters[key]
  const value = stored === undefined ? initial : key === 'denoise' ? Math.round(stored * 100) : stored
  const [entry, setEntry] = useState<string>()
  const update = (next: number) => {
    if (!Number.isFinite(next)) return
    const bounded = Math.max(min, Math.min(max, next))
    change({ ...filters, [key]: key === 'denoise' ? bounded / 100 : bounded })
  }
  return <div className="grade-control">
    <div className="grade-readout">
      <label htmlFor={id}>{label}{key === 'exposure' && <small> EV</small>}</label>
      <input className="grade-number" type="number" aria-label={`${label} value`} min={min} max={max} step={step}
        disabled={disabled} value={entry ?? value} onChange={event => setEntry(event.currentTarget.value)}
        onBlur={event => { if (entry !== undefined) update(event.currentTarget.valueAsNumber); setEntry(undefined) }}
        onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') setEntry(undefined) }} />
    </div>
    <input id={id} type="range" min={min} max={max} step={step} value={value} disabled={disabled}
      onChange={event => update(event.currentTarget.valueAsNumber)} />
  </div>
}

export function GradeControls(props: Props) {
  const [group, setGroup] = useState<keyof typeof adjustmentGroups | 'Color Mixer'>('Light')
  const [band, setBand] = useState<(typeof mixerBands)[number]>('Green')
  const render = (control: Control) => <GradeControl key={control.key} control={control} {...props} />
  return <>
    <div className="sliders">{mainControls.map(render)}</div>
    <details className="grade-adjust">
      <summary>Adjust</summary>
      <div className="grade-panel">
        <div className="switcher grade-groups" role="group" aria-label="Adjustment group">
          {(['Light', 'Color', 'Color Mixer', 'Effects', 'Detail'] as const).map(name => <button key={name} type="button"
            aria-pressed={group === name} onClick={() => setGroup(name)}>{name}</button>)}
        </div>
        {group === 'Color Mixer' && <label className="grade-band">Color range<select value={band}
          onChange={event => setBand(event.currentTarget.value as typeof band)}>
          {mixerBands.map(name => <option key={name}>{name}</option>)}
        </select></label>}
        <div className="sliders grade-secondary" role="group" aria-label={`${group} controls`}>
          {(group === 'Color Mixer' ? mixerControls(band) : adjustmentGroups[group]).map(render)}
        </div>
      </div>
    </details>
  </>
}