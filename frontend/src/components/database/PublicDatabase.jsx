import { useEffect, useMemo, useState } from 'react'
import { DB_CSS } from './dbStyles'
import TableView from './TableView'
import BoardView from './BoardView'
import GalleryView from './GalleryView'
import CalendarView from './CalendarView'
import { PropDisplay } from './PropertyValue'
import DbInsights, { isPeopleProp } from './DbInsights'
import { FilterMenu, SortMenu, PropertiesMenu, newRule } from './ViewMenus'
import { cleanFilter, valueText, viewRows, visibleProps } from './dbModel'
import { API_BASE_URL } from '../../services/api'
import { downloadBlob } from '../../utils/download'

const noop = () => {}
// Rows drawn at a time in a table, board or gallery (a calendar shows a month).
const STEP = 100

const PUBLIC_CSS = `
.fdb-public .fdb-lines-3 .fdb-cell,.fdb-public .fdb-lines-6 .fdb-cell,.fdb-public .fdb-lines-1 .fdb-cell{display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden;min-height:0;padding-bottom:0;margin-bottom:6px}
.fdb-public .fdb-lines-1 .fdb-cell{-webkit-line-clamp:1}
.fdb-public .fdb-lines-3 .fdb-cell{-webkit-line-clamp:3}
.fdb-public .fdb-lines-6 .fdb-cell{-webkit-line-clamp:6}
.fdb-public .fdb-peek-back{position:fixed;inset:0;background:rgba(10,12,20,.45);z-index:60;display:flex;justify-content:flex-end}
.fdb-public .fdb-peek{width:min(560px,100%);height:100%;overflow:auto;background:var(--db-bg,var(--pv-card,#fff));color:var(--db-text);
  border-left:1px solid var(--db-line);padding:20px 22px calc(24px + env(safe-area-inset-bottom));box-shadow:-12px 0 40px rgba(0,0,0,.25)}
.fdb-public .fdb-peek h2{font-size:20px;font-weight:800;margin:0 0 14px;color:var(--db-ink);line-height:1.25}
.fdb-public .fdb-peek dl{display:grid;grid-template-columns:minmax(90px,150px) 1fr;gap:10px 14px;margin:0}
.fdb-public .fdb-peek dt{font-size:12.5px;color:var(--db-mute);padding-top:7px}
.fdb-public .fdb-peek dd{margin:0;min-width:0}
.fdb-public .fdb-peek dd .fdb-cell{cursor:default;white-space:pre-wrap}
.fdb-public .fdb-count-line{font-size:12.5px;color:var(--db-mute);margin-right:4px;white-space:nowrap}
`

/**
 * A published database, read-only: its saved views as tabs (the default one
 * first shown). A visitor can search, filter, sort and choose columns for
 * themselves (nothing is saved), open a row to read it in full, and download
 * what they see as CSV. A row links to its own page only when that page is
 * itself published.
 */
export default function PublicDatabase({ page }) {
  const schema = page?.metadata?.database
  const rows = page?.database_rows || []
  const [viewId, setViewId] = useState(schema?.default_view)
  const [limit, setLimit] = useState(STEP)
  // The visitor's own layout (filter, sort, columns, widths, row height,
  // insights), remembered in this browser for this page only.
  const storeKey = `fdb_public_${page?.id || page?.slug || ''}`
  const saved = useMemo(() => {
    try { return JSON.parse(localStorage.getItem(storeKey) || '{}') || {} } catch { return {} }
  }, [storeKey])
  const [own, setOwn] = useState(() => (saved.own && typeof saved.own === 'object' ? saved.own : {}))
  const [search, setSearch] = useState('')
  const [menu, setMenu] = useState(null)
  const [lines, setLines] = useState(() => ([1, 3, 6, 0].includes(saved.lines) ? saved.lines : 3))
  const [insights, setInsights] = useState(() => saved.insights === true)
  const [peek, setPeek] = useState(null)
  useEffect(() => {
    try { localStorage.setItem(storeKey, JSON.stringify({ own, lines, insights })) } catch { /* storage off */ }
  }, [storeKey, own, lines, insights])
  const base = schema?.views?.find(v => v.id === viewId) || schema?.views?.[0]
  const view = base ? { ...base, ...(own[base.id] || {}) } : null
  const updateView = (patch) => setOwn(o => ({ ...o, [base.id]: { ...(o[base.id] || {}), ...patch } }))

  const shown = useMemo(() => {
    if (!view) return []
    const list = viewRows(rows, view, schema)
    const q = search.trim().toLowerCase()
    if (!q) return list
    const props = schema.properties
    return list.filter(r => (r.title || '').toLowerCase().includes(q)
      || props.some(p => p.type !== 'title' && valueText(r, p).toLowerCase().includes(q)))
  }, [rows, view, schema, search])

  useEffect(() => {
    if (!peek) return undefined
    const onKey = (e) => { if (e.key === 'Escape') setPeek(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [peek])

  if (!schema || !view) return <div style={{ color: 'var(--pv-mute)', fontSize: 14, padding: '40px 0', textAlign: 'center' }}>This database has no views.</div>

  const rowHref = (r) => (r.slug ? `/p/${encodeURIComponent(r.slug)}` : null)
  const paged = view.type === 'calendar' ? shown : shown.slice(0, limit)
  const common = {
    schema, view, rows: paged, total: shown.length, readOnly: true, rowHref, onUpdateView: noop, onAddRow: noop,
    apiBase: API_BASE_URL, onOpenRow: setPeek,
  }
  // Auto-fit: each column as wide as its longest value needs, within reason.
  const fitColumns = () => {
    const widths = {}
    for (const p of cols) {
      let longest = p.name.length + 4
      for (const r of shown.slice(0, 300)) {
        const t = p.type === 'title' ? (r.title || '') : valueText(r, p)
        longest = Math.max(longest, Math.min(t.length, 60))
      }
      widths[p.id] = Math.round(Math.max(110, Math.min(460, longest * 7.2 + 28)))
    }
    updateView({ widths })
  }
  // A bar in Insights: the rows with that value, or every row a person is in
  // (any option naming them), in place of an earlier pick on that column.
  const pickFilter = (prop, optionIds) => {
    const ids = [...new Set(Array.isArray(optionIds) ? optionIds : [optionIds])]
    const cmp = prop.type === 'multi_select' ? 'contains' : 'eq'
    const rule = ids.length === 1 ? { prop: prop.id, cmp, value: ids[0] }
      : { op: 'or', rules: ids.map(id => ({ prop: prop.id, cmp, value: id })) }
    const touches = (r) => r.prop === prop.id || (Array.isArray(r.rules) && r.rules.some(x => x.prop === prop.id))
    const rules = (cleanFilter(view.filter, schema)?.rules || []).filter(r => !touches(r))
    updateView({ filter: { op: 'and', rules: [...rules, rule] } })
    setLimit(STEP)
  }
  const filterCount = cleanFilter(view.filter, schema)?.rules.length || 0
  const changed = Boolean(own[base.id] && Object.keys(own[base.id]).length) || search.trim()
  const cols = visibleProps(schema, view)
  // Frozen columns: the visitor's choice, else the title and any people
  // column (Dependency, Owner…), so who is involved stays in view.
  const pinned = Array.isArray(view.pinned) ? view.pinned
    : [schema.properties.find(p => p.type === 'title')?.id, ...schema.properties.filter(isPeopleProp).map(p => p.id)].filter(Boolean)
  const togglePin = (id) => updateView({ pinned: pinned.includes(id) ? pinned.filter(x => x !== id) : [...pinned, id] })

  const exportCsv = () => {
    const esc = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
    const guard = (s) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s)
    const lines = [cols.map(p => esc(p.name)).join(',')]
    for (const r of shown) lines.push(cols.map(p => esc(guard(p.type === 'title' ? (r.title || '') : valueText(r, p)))).join(','))
    downloadBlob(new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }),
      `${(page.title || 'database').replace(/[^\w\- ]+/g, '').trim() || 'database'}.csv`)
  }

  return (
    <div className="fdb fdb-public" data-testid="public-database">
      <style>{DB_CSS + PUBLIC_CSS}</style>
      <div className="fdb-bar" style={{ justifyContent: 'space-between' }}>
        <div className="fdb-tabs" role="tablist" aria-label="Views">
          {schema.views.map(v => (
            <button key={v.id} type="button" role="tab" className="fdb-tab" aria-selected={v.id === view.id}
              onClick={() => { setViewId(v.id); setLimit(STEP); setMenu(null) }}>{v.name}</button>
          ))}
        </div>
        <div className="fdb-tools">
          <span className="fdb-count-line" aria-live="polite">
            {shown.length === rows.length ? `${rows.length} rows` : `${shown.length} of ${rows.length} rows`}
          </span>
          <input className="fdb-input" type="search" placeholder="Search" aria-label="Search rows" value={search}
            onChange={e => { setSearch(e.target.value); setLimit(STEP) }} style={{ width: 160, minHeight: 30 }} />
          <span style={{ position: 'relative' }}>
            <button type="button" className={`fdb-btn${filterCount ? ' on' : ''}`} aria-expanded={menu === 'filter'}
              onClick={() => {
                if (!view.filter?.rules?.length && menu !== 'filter') updateView({ filter: { op: 'and', rules: [newRule(schema.properties)] } })
                setMenu(m => (m === 'filter' ? null : 'filter'))
              }}>
              Filter{filterCount ? ` · ${filterCount}` : ''}
            </button>
            {menu === 'filter' && (
              <FilterMenu filter={view.filter} schema={schema} onChange={filter => updateView({ filter })}
                onClose={() => { setMenu(null); if (!cleanFilter(view.filter, schema)) updateView({ filter: null }) }} />
            )}
          </span>
          <span style={{ position: 'relative' }}>
            <button type="button" className={`fdb-btn${view.sort?.length ? ' on' : ''}`} aria-expanded={menu === 'sort'}
              onClick={() => setMenu(m => (m === 'sort' ? null : 'sort'))}>
              Sort{view.sort?.length ? ` · ${view.sort.length}` : ''}
            </button>
            {menu === 'sort' && <SortMenu sort={view.sort || []} schema={schema} onChange={sort => updateView({ sort })} onClose={() => setMenu(null)} />}
          </span>
          {view.type !== 'calendar' && (
            <span style={{ position: 'relative' }}>
              <button type="button" className="fdb-btn" aria-expanded={menu === 'props'} onClick={() => setMenu(m => (m === 'props' ? null : 'props'))}>Columns</button>
              {menu === 'props' && <PropertiesMenu view={view} schema={schema} onChange={updateView} onClose={() => setMenu(null)} />}
            </span>
          )}
          {view.type === 'table' && (
            <>
              <label className="fdb-count-line" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                Rows
                <select className="fdb-select" aria-label="Row height" value={lines} onChange={e => setLines(Number(e.target.value))}
                  style={{ width: 'auto', minHeight: 30, padding: '2px 6px' }}>
                  <option value={1}>Single line</option>
                  <option value={3}>Compact</option>
                  <option value={6}>Tall</option>
                  <option value={0}>Full text</option>
                </select>
              </label>
              <button type="button" className="fdb-btn" onClick={fitColumns} title="Size every column to its content">Fit columns</button>
            </>
          )}
          <button type="button" className={`fdb-btn${insights ? ' on' : ''}`} aria-pressed={insights} onClick={() => setInsights(v => !v)}>Insights</button>
          <button type="button" className="fdb-btn" onClick={exportCsv} title="Download the rows shown as CSV">⇩ CSV</button>
          {changed && (
            <button type="button" className="fdb-btn" onClick={() => { setOwn(o => ({ ...o, [base.id]: {} })); setSearch('') }}>Reset</button>
          )}
        </div>
      </div>
      {insights && <DbInsights schema={schema} rows={shown} total={rows.length} onPick={pickFilter} />}
      <div role="tabpanel" aria-label={view.name} className={lines ? `fdb-lines-${lines}` : undefined}>
        {view.type === 'table' && <TableView {...common} arrange onUpdateView={updateView} pinned={pinned} onTogglePin={togglePin} />}
        {view.type === 'board' && <BoardView {...common} onMove={noop} />}
        {view.type === 'gallery' && <GalleryView {...common} />}
        {view.type === 'calendar' && <CalendarView {...common} onReschedule={noop} />}
      </div>
      {!shown.length && rows.length > 0 && (
        <div className="fdb-count" style={{ padding: '24px 0', textAlign: 'center' }}>No rows match. <button type="button" className="fdb-btn" onClick={() => { setOwn(o => ({ ...o, [base.id]: {} })); setSearch('') }}>Clear search and filters</button></div>
      )}
      {paged.length < shown.length && (
        <button type="button" className="fdb-add-row" onClick={() => setLimit(l => l + STEP)}>
          Show more ({shown.length - paged.length} more)
        </button>
      )}
      {peek && (
        <div className="fdb-peek-back" onClick={e => { if (e.target === e.currentTarget) setPeek(null) }}>
          <aside className="fdb-peek" role="dialog" aria-modal="true" aria-label={peek.title || 'Row'}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
              <h2>{peek.icon ? `${peek.icon} ` : ''}{peek.title || 'Untitled'}</h2>
              <button type="button" className="fdb-btn" onClick={() => setPeek(null)} aria-label="Close">✕</button>
            </div>
            <dl>
              {schema.properties.filter(p => p.type !== 'title').map(p => (
                <div key={p.id} style={{ display: 'contents' }}>
                  <dt>{p.name}</dt>
                  <dd><PropDisplay prop={p} row={peek} /></dd>
                </div>
              ))}
            </dl>
            {rowHref(peek) && <p style={{ marginTop: 18 }}><a href={rowHref(peek)} className="fdb-btn" style={{ border: '1px solid var(--db-line)' }}>Open its page ↗</a></p>}
          </aside>
        </div>
      )}
    </div>
  )
}
