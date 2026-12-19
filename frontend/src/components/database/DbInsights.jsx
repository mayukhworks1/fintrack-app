// Insights over the rows a viewer is looking at: how many there are, how they
// split by each dropdown (a bar per option; click one to filter by it), and
// totals for number columns and the span of date columns.
import { useMemo, useState } from 'react'
import { aggregate, formatDate, formatNumber, optionOf, rawValue } from './dbModel'

const CSS = `
.fdb-ins{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px;margin:10px 0 12px}
.fdb-ins-card{border:1px solid var(--db-line);border-radius:12px;padding:12px 14px;background:var(--db-card,transparent);min-width:0}
.fdb-ins-card h4{margin:0 0 8px;font-size:12px;font-weight:600;color:var(--db-mute);text-transform:uppercase;letter-spacing:.04em}
.fdb-ins-kpi{display:flex;gap:18px;flex-wrap:wrap}
.fdb-ins-kpi b{display:block;font-size:22px;font-weight:800;color:var(--db-ink);font-variant-numeric:tabular-nums;line-height:1.1}
.fdb-ins-kpi span{font-size:12px;color:var(--db-mute)}
.fdb-ins-bar{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:2px 8px;width:100%;padding:4px 6px;margin:0 -6px;border:0;border-radius:8px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.fdb-ins-bar:hover{background:var(--db-hover)}
.fdb-ins-bar .l{font-size:13px;color:var(--db-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fdb-ins-bar .n{font-size:12px;color:var(--db-mute);font-variant-numeric:tabular-nums}
.fdb-ins-bar .t{grid-column:1/-1;height:6px;border-radius:99px;background:var(--db-line);overflow:hidden}
.fdb-ins-bar .t i{display:block;height:100%;border-radius:99px}
.fdb-ins-tabs{display:flex;gap:4px;margin:10px 0 0}
.fdb-ins-tabs button{border:1px solid var(--db-line);background:none;color:var(--db-text);font:inherit;font-size:12.5px;padding:5px 11px;border-radius:999px;cursor:pointer}
.fdb-ins-tabs button[aria-selected=true]{background:var(--db-ink);color:var(--db-bg);border-color:var(--db-ink)}
.fdb-pv{margin:10px 0 12px;border:1px solid var(--db-line);border-radius:12px;padding:12px 14px}
.fdb-pv-ctl{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:10px;font-size:12.5px;color:var(--db-mute)}
.fdb-pv-ctl select{min-height:30px}
.fdb-pv-scroll{overflow:auto;max-width:100%}
.fdb-pv table{border-collapse:separate;border-spacing:0;font-size:13px;min-width:100%}
.fdb-pv th,.fdb-pv td{padding:7px 10px;border-bottom:1px solid var(--db-line);text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.fdb-pv th{color:var(--db-mute);font-weight:600;font-size:12px;position:sticky;top:0;background:var(--db-bg)}
.fdb-pv th:first-child,.fdb-pv td:first-child{text-align:left;position:sticky;left:0;background:var(--db-bg);color:var(--db-ink);font-weight:600;max-width:220px;overflow:hidden;text-overflow:ellipsis}
.fdb-pv td button{all:unset;cursor:pointer;display:block;width:100%;color:var(--db-ink)}
.fdb-pv td button:focus-visible{outline:2px solid var(--db-accent);border-radius:4px}
.fdb-pv .tot{font-weight:700;color:var(--db-ink)}
`

const SPLIT = /\s*(?:,|;|&|\band\b)\s*/i
const PEOPLE = /depend|owner|people|person|assign|member|responsible|\bwho\b/i
export const splitNames = (name) => String(name || '').split(SPLIT).map(x => x.trim()).filter(Boolean)
/** A dropdown of people, where one option may name several ("Sakshi, Shami"). */
const nameLike = (x) => x.split(/\s+/).length <= 2 && x.length <= 24 && /^[A-Z]/.test(x)
export const isPeopleProp = (p) => {
  if (p.type !== 'select' && p.type !== 'multi_select') return false
  if (PEOPLE.test(p.name)) return true
  // Otherwise only when several options are lists of short names
  // ("Sakshi, Shami"), not phrases ("Live; case studies in rework").
  const lists = (p.options || []).map(o => splitNames(o.name)).filter(parts => parts.length > 1)
  return lists.length >= 2 && lists.every(parts => parts.every(nameLike))
}

const BAR = { gray: '#94a3b8', brown: '#a16207', orange: '#ea580c', yellow: '#ca8a04', green: '#16a34a', blue: '#2563eb', purple: '#7c3aed', pink: '#db2777', red: '#dc2626' }

function Overview({ schema, rows, total, onPick }) {
  const cards = useMemo(() => {
    const out = []
    for (const p of schema.properties) {
      if (p.type === 'select' || p.type === 'multi_select') {
        // People are counted one by one: "Sakshi, Shami" counts for both.
        const people = isPeopleProp(p)
        const counts = new Map()   // label -> { n, ids:Set, color }
        let blank = 0
        for (const r of rows) {
          const v = rawValue(r, p)
          const ids = p.type === 'select' ? (v ? [v] : []) : (Array.isArray(v) ? v : [])
          const labels = new Map()
          for (const id of ids) {
            const opt = optionOf(p, id)
            if (!opt) continue
            for (const name of people ? splitNames(opt.name) : [opt.name]) {
              const key = name.toLowerCase()
              if (!labels.has(key)) labels.set(key, { name, id, color: opt.color })
            }
          }
          if (!labels.size) blank++
          for (const [key, l] of labels) {
            const c = counts.get(key) || { name: l.name, n: 0, ids: new Set(), color: l.color }
            c.n++
            counts.set(key, c)
          }
        }
        // Every option that names the person, so a click finds all their rows.
        if (people) {
          for (const o of p.options || []) {
            for (const name of splitNames(o.name)) counts.get(name.toLowerCase())?.ids.add(o.id)
          }
        } else {
          for (const o of p.options || []) counts.get(o.name.toLowerCase())?.ids.add(o.id)
        }
        const items = [...counts.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
        const cap = people ? 16 : 8
        if (items.length) out.push({ kind: 'split', prop: p, people, items: items.slice(0, cap), more: Math.max(0, items.length - cap), blank })
      } else if (p.type === 'number') {
        const vals = rows.map(r => rawValue(r, p)).filter(v => typeof v === 'number' && Number.isFinite(v))
        if (vals.length) out.push({ kind: 'num', prop: p, sum: aggregate(rows, p, 'sum'), avg: aggregate(rows, p, 'avg'), n: vals.length })
      } else if (p.type === 'date') {
        const vals = rows.map(r => rawValue(r, p)).filter(Boolean).map(v => String(v).slice(0, 10)).sort()
        if (vals.length) out.push({ kind: 'date', prop: p, first: vals[0], last: vals[vals.length - 1], n: vals.length })
      }
    }
    return out
  }, [schema, rows])

  return (
    <section aria-label="Insights">
      <style>{CSS}</style>
      <div className="fdb-ins">
        <div className="fdb-ins-card">
          <h4>Rows</h4>
          <div className="fdb-ins-kpi">
            <div><b>{rows.length.toLocaleString('en-IN')}</b><span>{rows.length === total ? 'in total' : `of ${total.toLocaleString('en-IN')} shown`}</span></div>
            {cards.filter(c => c.kind === 'num').slice(0, 2).map(c => (
              <div key={c.prop.id}><b>{formatNumber(c.sum, c.prop.format)}</b><span>total {c.prop.name}</span></div>
            ))}
          </div>
        </div>
        {cards.map(c => {
          if (c.kind === 'split') {
            const max = Math.max(...c.items.map(x => x.n), 1)
            return (
              <div key={c.prop.id} className="fdb-ins-card">
                <h4>{c.people ? `Per person · ${c.prop.name}` : `By ${c.prop.name}`}</h4>
                {c.items.map(x => (
                  <button key={x.name} type="button" className="fdb-ins-bar" onClick={() => onPick?.(c.prop, [...x.ids], x.name)}
                    title={c.people ? `Show every row ${x.name} is in` : `Show only ${c.prop.name}: ${x.name}`}>
                    <span className="l">{x.name}</span>
                    <span className="n">{x.n} · {Math.round((x.n / Math.max(rows.length, 1)) * 100)}%</span>
                    <span className="t" aria-hidden="true"><i style={{ width: `${(x.n / max) * 100}%`, background: BAR[x.color] || BAR.blue }} /></span>
                  </button>
                ))}
                {(c.more > 0 || c.blank > 0) && (
                  <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--db-mute)' }}>
                    {[c.more ? `${c.more} more` : '', c.blank ? `${c.blank} without a value` : ''].filter(Boolean).join(' · ')}
                  </p>
                )}
              </div>
            )
          }
          if (c.kind === 'num') {
            return (
              <div key={c.prop.id} className="fdb-ins-card">
                <h4>{c.prop.name}</h4>
                <div className="fdb-ins-kpi">
                  <div><b>{formatNumber(c.sum, c.prop.format)}</b><span>total</span></div>
                  <div><b>{formatNumber(c.avg, c.prop.format)}</b><span>average</span></div>
                  <div><b>{c.n}</b><span>with a value</span></div>
                </div>
              </div>
            )
          }
          return (
            <div key={c.prop.id} className="fdb-ins-card">
              <h4>{c.prop.name}</h4>
              <div className="fdb-ins-kpi">
                <div><b style={{ fontSize: 16 }}>{formatDate(c.first)}</b><span>earliest</span></div>
                <div><b style={{ fontSize: 16 }}>{formatDate(c.last)}</b><span>latest</span></div>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}


// What a row counts as along one dimension: the option names (people split
// one by one), Yes/No for a checkbox. [{ label, ids }].
function dimension(prop) {
  const people = isPeopleProp(prop)
  const labels = new Map()
  for (const o of prop.options || []) {
    for (const name of people ? splitNames(o.name) : [o.name]) {
      const k = name.toLowerCase()
      if (!labels.has(k)) labels.set(k, { label: name, ids: new Set() })
      labels.get(k).ids.add(o.id)
    }
  }
  const of = (row) => {
    if (prop.type === 'checkbox') return [rawValue(row, prop) === true ? 'Yes' : 'No']
    const v = rawValue(row, prop)
    const ids = prop.type === 'select' ? (v ? [v] : []) : (Array.isArray(v) ? v : [])
    const out = new Set()
    for (const id of ids) {
      const o = optionOf(prop, id)
      if (!o) continue
      for (const name of people ? splitNames(o.name) : [o.name]) out.add(name)
    }
    return out.size ? [...out] : ['(none)']
  }
  return { of, ids: (label) => [...(labels.get(label.toLowerCase())?.ids || [])] }
}

function Pivot({ schema, rows, onPickMany }) {
  const dims = schema.properties.filter(p => ['select', 'multi_select', 'checkbox'].includes(p.type))
  const nums = schema.properties.filter(p => p.type === 'number')
  const people = dims.find(isPeopleProp)
  const status = dims.find(p => /status/i.test(p.name))
  const [rowId, setRowId] = useState((people || dims[0])?.id || '')
  const [colId, setColId] = useState((status && status !== people ? status : dims.find(p => p.id !== (people || dims[0])?.id))?.id || '')
  const [measure, setMeasure] = useState('count')
  const rp = dims.find(p => p.id === rowId)
  const cp = dims.find(p => p.id === colId) || null
  const grid = useMemo(() => {
    if (!rp) return null
    const rd = dimension(rp), cd = cp ? dimension(cp) : null
    const [kind, numId] = measure.split(':')
    const np = nums.find(p => p.id === numId)
    const cell = new Map(), rowsSeen = new Map(), colsSeen = new Map()
    const add = (map, k, v) => { const c = map.get(k) || { sum: 0, n: 0 }; c.sum += v; c.n += 1; map.set(k, c) }
    for (const r of rows) {
      const v = np ? rawValue(r, np) : 1
      if (np && !(typeof v === 'number' && Number.isFinite(v))) continue
      for (const a of rd.of(r)) {
        add(rowsSeen, a, v)
        for (const b of cd ? cd.of(r) : ['Total']) { add(cell, `${a}\u0000${b}`, v); if (cd) add(colsSeen, b, v) }
      }
    }
    const val = (c) => (!c ? null : kind === 'avg' ? c.sum / c.n : kind === 'sum' ? c.sum : c.n)
    // Biggest first; "(none)" always last.
    const order = (seen) => (a, b) => ((a === '(none)') - (b === '(none)')) || (val(seen.get(b)) - val(seen.get(a))) || a.localeCompare(b)
    const rowKeys = [...rowsSeen.keys()].sort(order(rowsSeen))
    const colKeys = cd ? [...colsSeen.keys()].sort(order(colsSeen)) : ['Total']
    let max = 0
    for (const c of cell.values()) max = Math.max(max, val(c) || 0)
    return { rd, cd, rowKeys, colKeys, cell, rowsSeen, colsSeen, val, max, np }
  }, [rp, cp, measure, rows, nums])
  if (!dims.length) return <p className="fdb-count">This database has no dropdown or checkbox columns to break down.</p>
  const fmt = (x) => (x == null ? '' : grid?.np ? formatNumber(x, grid.np.format) : Math.round(x * 100) / 100)
  const pick = (a, b) => {
    const picks = []
    if (a !== '(none)') picks.push({ prop: rp, ids: grid.rd.ids(a) })
    if (cp && b !== '(none)' && b !== 'Total') picks.push({ prop: cp, ids: grid.cd.ids(b) })
    if (picks.length) onPickMany?.(picks)
  }
  return (
    <div className="fdb-pv">
      <div className="fdb-pv-ctl">
        <label>Rows <select className="fdb-select" value={rowId} onChange={e => setRowId(e.target.value)}>{dims.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label>Columns <select className="fdb-select" value={colId} onChange={e => setColId(e.target.value)}>
          <option value="">(none)</option>{dims.filter(p => p.id !== rowId).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>
        <label>Show <select className="fdb-select" value={measure} onChange={e => setMeasure(e.target.value)}>
          <option value="count">Number of rows</option>
          {nums.map(p => <option key={`s${p.id}`} value={`sum:${p.id}`}>Total {p.name}</option>)}
          {nums.map(p => <option key={`a${p.id}`} value={`avg:${p.id}`}>Average {p.name}</option>)}
        </select></label>
        <span>Click a number to see those rows.</span>
      </div>
      {grid && (
        <div className="fdb-pv-scroll">
          <table aria-label={`${rp.name}${cp ? ` by ${cp.name}` : ''}`}>
            <thead><tr><th scope="col">{rp.name}{cp ? ` / ${cp.name}` : ''}</th>{grid.colKeys.map(c => <th key={c} scope="col">{c}</th>)}{cp && <th scope="col">Total</th>}</tr></thead>
            <tbody>
              {grid.rowKeys.map(a => (
                <tr key={a}>
                  <th scope="row" style={{ textAlign: 'left' }}>{a}</th>
                  {grid.colKeys.map(b => {
                    const v = grid.val(grid.cell.get(`${a}\u0000${b}`))
                    const heat = v && grid.max ? Math.round((v / grid.max) * 42) + 6 : 0
                    return (
                      <td key={b} style={heat ? { background: `color-mix(in srgb, var(--db-accent) ${heat}%, transparent)` } : undefined}>
                        {v ? <button type="button" onClick={() => pick(a, b)} aria-label={`${a}, ${b}: ${fmt(v)}`}>{fmt(v)}</button> : <span style={{ color: 'var(--db-mute)' }}>·</span>}
                      </td>
                    )
                  })}
                  {cp && <td className="tot">{fmt(grid.val(grid.rowsSeen.get(a)))}</td>}
                </tr>
              ))}
              {cp && (
                <tr>
                  <th scope="row" style={{ textAlign: 'left' }}>Total</th>
                  {grid.colKeys.map(b => <td key={b} className="tot">{fmt(grid.val(grid.colsSeen.get(b)))}</td>)}
                  <td className="tot">{grid.measureTotal ?? ''}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {grid && isPeopleProp(rp) && <p className="fdb-count" style={{ marginTop: 6 }}>A row with two people counts once for each.</p>}
    </div>
  )
}

export default function DbInsights({ schema, rows, total, onPick, onPickMany }) {
  const [tab, setTab] = useState('overview')
  return (
    <div>
      <div className="fdb-ins-tabs" role="tablist" aria-label="Insights views">
        <button type="button" role="tab" aria-selected={tab === 'overview'} onClick={() => setTab('overview')}>Overview</button>
        <button type="button" role="tab" aria-selected={tab === 'pivot'} onClick={() => setTab('pivot')}>Pivot table</button>
      </div>
      {tab === 'overview'
        ? <Overview schema={schema} rows={rows} total={total} onPick={onPick} />
        : <><style>{CSS}</style><Pivot schema={schema} rows={rows} onPickMany={onPickMany} /></>}
    </div>
  )
}
