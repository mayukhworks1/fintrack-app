// Insights over the rows a viewer is looking at: how many there are, how they
// split by each dropdown (a bar per option; click one to filter by it), and
// totals for number columns and the span of date columns.
import { useMemo } from 'react'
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

export default function DbInsights({ schema, rows, total, onPick }) {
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
