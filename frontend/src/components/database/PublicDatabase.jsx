import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DB_CSS } from './dbStyles'
import TableView from './TableView'
import BoardView from './BoardView'
import GalleryView from './GalleryView'
import CalendarView from './CalendarView'
import RowPanel from './RowPanel'
import NoteComposer from './NoteComposer'
import DbInsights, { isPeopleProp } from './DbInsights'
import { FilterMenu, SortMenu, PropertiesMenu, newRule } from './ViewMenus'
import { cleanFilter, valueText, viewRows, visibleProps } from './dbModel'
import { API_BASE_URL, api } from '../../services/api'
import { downloadBlob } from '../../utils/download'

const noop = () => {}

// How many notes sit on each cell; a note on a whole row counts on every column.
function useMemoNotes(notes, colIds) {
  const out = new Map()
  for (const n of notes) {
    if (n.resolved) continue
    const props = n.anchor?.props?.length ? n.anchor.props : colIds
    for (const r of n.anchor?.rows || []) for (const p of props) out.set(`${r}|${p}`, (out.get(`${r}|${p}`) || 0) + 1)
  }
  return out
}
// Rows drawn at a time in a table, board or gallery (a calendar shows a month).
const STEP = 100

const PUBLIC_CSS = `
.fdb-public .fdb-lines-3 .fdb-cell,.fdb-public .fdb-lines-6 .fdb-cell,.fdb-public .fdb-lines-1 .fdb-cell{display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden;min-height:0;padding-bottom:0;margin-bottom:6px}
.fdb-public .fdb-lines-1 .fdb-cell{-webkit-line-clamp:1}
.fdb-public .fdb-lines-3 .fdb-cell{-webkit-line-clamp:3}
.fdb-public .fdb-lines-6 .fdb-cell{-webkit-line-clamp:6}
.fdb-public .fdb-count-line{font-size:12.5px;color:var(--db-mute);margin-right:4px;white-space:nowrap}
.fdb-public .fdb-selbar{position:fixed;left:50%;bottom:calc(18px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:55;display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:center;
  max-width:calc(100vw - 24px);padding:8px 10px 8px 14px;border-radius:14px;background:var(--db-ink);color:var(--db-bg);box-shadow:0 12px 36px rgba(0,0,0,.28);font-size:13px}
.fdb-public .fdb-selbar button{border:0;border-radius:9px;padding:6px 11px;font:inherit;font-weight:600;cursor:pointer;background:rgba(255,255,255,.14);color:inherit}
.fdb-public .fdb-selbar button.go{background:var(--db-accent);color:#fff}
.fdb-public .fdb-notes{position:fixed;inset:0;z-index:2000;display:flex;justify-content:flex-end;background:rgba(10,12,20,.35)}
.fdb-public .fdb-notes aside{width:min(440px,100%);height:100%;overflow:auto;background:var(--db-bg);border-left:1px solid var(--db-line);padding:16px 16px calc(24px + env(safe-area-inset-bottom));box-shadow:-18px 0 50px rgba(0,0,0,.2)}
.fdb-public .fdb-note-item{display:block;width:100%;text-align:left;border:1px solid var(--db-line);border-radius:12px;padding:10px 12px;margin:8px 0;background:none;color:inherit;font:inherit;cursor:pointer}
.fdb-public .fdb-note-item:hover{background:var(--db-hover)}
.fdb-public .fdb-a11y{position:absolute;right:0;top:calc(100% + 6px);z-index:30;width:250px;padding:12px;border:1px solid var(--db-line);border-radius:12px;background:var(--db-bg);box-shadow:0 12px 32px rgba(0,0,0,.18);font-size:13px}
.fdb-public .fdb-a11y .seg{display:flex;gap:4px;margin:6px 0 12px}
.fdb-public .fdb-a11y .seg button{flex:1;border:1px solid var(--db-line);border-radius:8px;background:none;color:inherit;padding:5px 0;cursor:pointer;font:inherit}
.fdb-public .fdb-a11y .seg button[aria-pressed=true]{background:var(--db-ink);color:var(--db-bg)}
.fdb-public.fdb-hc{--db-line:#4b5563;--db-mute:var(--db-text)}
.fdb-public.fdb-hc .fdb-table th,.fdb-public.fdb-hc .fdb-table td{border-color:#4b5563}
.fdb-public.fdb-hc :focus-visible{outline:3px solid var(--db-accent)!important;outline-offset:2px}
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
  const [textSize, setTextSize] = useState(() => ([90, 100, 115, 130].includes(saved.textSize) ? saved.textSize : 100))
  const [contrast, setContrast] = useState(() => saved.contrast === true)
  const [peekId, setPeekId] = useState(() => {
    const m = typeof location !== 'undefined' && location.hash.match(/row=([A-Za-z0-9_-]+)/)
    return m ? m[1] : null
  })
  // Cells picked for a note: "rowId|propId" keys, and where a shift-click range starts.
  const [picked, setPicked] = useState(() => new Set())
  const pickStart = useRef(null)
  const [composer, setComposer] = useState(null)   // { anchor, label }
  const [notes, setNotes] = useState([])
  const [notesOn, setNotesOn] = useState(false)
  const [notesOpen, setNotesOpen] = useState(false)
  const searchRef = useRef(null)
  useEffect(() => {
    try { localStorage.setItem(storeKey, JSON.stringify({ own, lines, insights, textSize, contrast })) } catch { /* storage off */ }
  }, [storeKey, own, lines, insights, textSize, contrast])
  // Notes on this page (switched off by the owner, or not available: none).
  const slug = page?.slug
  const loadNotes = useCallback(() => {
    if (!slug || typeof api?.pages?.publicNotes !== 'function') return
    api.pages.publicNotes(slug)
      .then(r => { setNotesOn(!!r?.enabled); setNotes(Array.isArray(r?.notes) ? r.notes : []) })
      .catch(() => setNotesOn(false))
  }, [slug])
  useEffect(() => { loadNotes() }, [loadNotes])
  // "/" jumps to search, as on most sites.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === '/' && !e.target.closest?.('input, textarea, select, [contenteditable]')) { e.preventDefault(); searchRef.current?.focus() }
      if (e.key === 'Escape' && picked.size && !composer) setPicked(new Set())
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [picked, composer])
  // The open row is in the address, so a link opens it.
  useEffect(() => {
    if (typeof history === 'undefined') return
    const url = new URL(location.href)
    url.hash = peekId ? `row=${peekId}` : ''
    history.replaceState(history.state, '', url.toString().replace(/#$/, ''))
  }, [peekId])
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


  if (!schema || !view) return <div style={{ color: 'var(--pv-mute)', fontSize: 14, padding: '40px 0', textAlign: 'center' }}>This database has no views.</div>

  const rowHref = (r) => (r.slug ? `/p/${encodeURIComponent(r.slug)}` : null)
  const paged = view.type === 'calendar' ? shown : shown.slice(0, limit)
  const common = {
    schema, view, rows: paged, total: shown.length, readOnly: true, rowHref, onUpdateView: noop, onAddRow: noop,
    apiBase: API_BASE_URL, onOpenRow: (r) => setPeekId(r.id),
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

  // Several picks at once (a pivot cell is two: its row and its column).
  const pickMany = (picks) => {
    let rules = cleanFilter(view.filter, schema)?.rules || []
    for (const { prop, ids } of picks) {
      const cmp = prop.type === 'multi_select' ? 'contains' : prop.type === 'checkbox' ? 'eq' : 'eq'
      const uniq = [...new Set(ids)]
      if (!uniq.length) continue
      const rule = uniq.length === 1 ? { prop: prop.id, cmp, value: uniq[0] } : { op: 'or', rules: uniq.map(id => ({ prop: prop.id, cmp, value: id })) }
      rules = rules.filter(r => !(r.prop === prop.id || (Array.isArray(r.rules) && r.rules.some(x => x.prop === prop.id))))
      rules = [...rules, rule]
    }
    updateView({ filter: rules.length ? { op: 'and', rules } : null })
    setLimit(STEP)
  }

  // Picking cells: a click picks one, shift-click the block from the last
  // pick, Ctrl/Cmd-click adds or removes one. Clicking a lone pick clears it.
  const colIds = cols.map(p => p.id)
  const rowIds = paged.map(r => r.id)
  const pickCell = (rowId, propId, e) => {
    if (!notesOn) return
    const key = `${rowId}|${propId}`
    setPicked(prev => {
      if (e.shiftKey && pickStart.current) {
        const [r0, p0] = pickStart.current
        const ri = [rowIds.indexOf(r0), rowIds.indexOf(rowId)].sort((a, b) => a - b)
        const ci = [colIds.indexOf(p0), colIds.indexOf(propId)].sort((a, b) => a - b)
        if (ri[0] < 0 || ci[0] < 0) return prev
        const next = new Set(e.metaKey || e.ctrlKey ? prev : [])
        for (let i = ri[0]; i <= ri[1]; i++) for (let j = ci[0]; j <= ci[1]; j++) next.add(`${rowIds[i]}|${colIds[j]}`)
        return next
      }
      pickStart.current = [rowId, propId]
      if (e.metaKey || e.ctrlKey) { const next = new Set(prev); next.has(key) ? next.delete(key) : next.add(key); return next }
      return prev.size === 1 && prev.has(key) ? new Set() : new Set([key])
    })
  }
  const noteIndex = useMemoNotes(notes, colIds)
  const cellsApi = notesOn ? {
    picked: (r, p) => picked.has(`${r}|${p}`),
    notes: (r, p) => noteIndex.get(`${r}|${p}`) || 0,
    pick: pickCell,
  } : null
  const describe = (rowSet, propSet) => {
    const names = schema.properties.filter(p => propSet.has(p.id)).map(p => p.name)
    const titles = rows.filter(r => rowSet.has(r.id)).map(r => r.title || 'Untitled')
    const what = names.length === schema.properties.length || !names.length ? 'whole row' : names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : '')
    const where = titles.length === 1 ? `“${titles[0].slice(0, 60)}”` : `${titles.length} rows`
    return `${what} · ${where}`
  }
  const startNoteFromPick = () => {
    const rowSet = new Set(), propSet = new Set()
    for (const k of picked) { const [r, p] = k.split('|'); rowSet.add(r); propSet.add(p) }
    setComposer({ anchor: { view: view.id, rows: [...rowSet], props: [...propSet], label: describe(rowSet, propSet) } })
  }
  const startNoteOnRow = (row) => {
    setComposer({ anchor: { view: view.id, rows: [row.id], props: [], label: describe(new Set([row.id]), new Set()) } })
  }
  const saveNote = async (who) => {
    let visitor = null
    try { visitor = localStorage.getItem('fdb_visitor') || `v${Math.random().toString(36).slice(2, 12)}`; localStorage.setItem('fdb_visitor', visitor) } catch { /* storage off */ }
    const made = await api.pages.publicAddNote(slug, { ...who, anchor: composer.anchor, visitor_id: visitor || undefined })
    setNotes(n => [...n, made])
    setPicked(new Set())
  }
  const peekIndex = peekId ? shown.findIndex(r => r.id === peekId) : -1
  const peekRow = peekIndex >= 0 ? shown[peekIndex] : (peekId ? rows.find(r => r.id === peekId) : null)
  const rowNotes = (id) => notes.filter(n => n.anchor?.rows?.includes(id))
  const pickedRows = new Set([...picked].map(k => k.split('|')[0]))

  const exportCsv = () => {
    const esc = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
    const guard = (s) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s)
    const lines = [cols.map(p => esc(p.name)).join(',')]
    for (const r of shown) lines.push(cols.map(p => esc(guard(p.type === 'title' ? (r.title || '') : valueText(r, p)))).join(','))
    downloadBlob(new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }),
      `${(page.title || 'database').replace(/[^\w\- ]+/g, '').trim() || 'database'}.csv`)
  }

  return (
    <div className={`fdb fdb-public${contrast ? ' fdb-hc' : ''}`} data-testid="public-database" style={textSize !== 100 ? { zoom: textSize / 100 } : undefined}>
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
          <input ref={searchRef} className="fdb-input" type="search" placeholder="Search  /" aria-label="Search rows" value={search}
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
          {notesOn && (
            <button type="button" className={`fdb-btn${notesOpen ? ' on' : ''}`} onClick={() => setNotesOpen(true)}
              title="Notes left on this page. Select cells to add one.">Notes{notes.length ? ` · ${notes.length}` : ''}</button>
          )}
          <button type="button" className="fdb-btn" onClick={exportCsv} title="Download the rows shown as CSV">⇩ CSV</button>
          <span style={{ position: 'relative' }}>
            <button type="button" className="fdb-btn" aria-expanded={menu === 'a11y'} aria-label="Display settings: text size and contrast"
              onClick={() => setMenu(m => (m === 'a11y' ? null : 'a11y'))}>Aa</button>
            {menu === 'a11y' && (
              <div className="fdb-a11y" role="dialog" aria-label="Display settings">
                <strong>Text size</strong>
                <div className="seg">
                  {[90, 100, 115, 130].map(n => <button key={n} type="button" aria-pressed={textSize === n} onClick={() => setTextSize(n)}>{n === 90 ? 'S' : n === 100 ? 'M' : n === 115 ? 'L' : 'XL'}</button>)}
                </div>
                <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input type="checkbox" checked={contrast} onChange={e => setContrast(e.target.checked)} /> High contrast
                </label>
                <p style={{ margin: '10px 0 0', color: 'var(--db-mute)', fontSize: 12, lineHeight: 1.5 }}>
                  Keys: <b>/</b> search · <b>↑ ↓</b> previous / next row in the row view · <b>Esc</b> close or clear the pick.
                </p>
              </div>
            )}
          </span>
          {changed && (
            <button type="button" className="fdb-btn" onClick={() => { setOwn(o => ({ ...o, [base.id]: {} })); setSearch('') }}>Reset</button>
          )}
        </div>
      </div>
      {insights && <DbInsights schema={schema} rows={shown} total={rows.length} onPick={pickFilter} onPickMany={pickMany} />}
      {notesOn && view.type === 'table' && !picked.size && (
        <p className="fdb-count" style={{ margin: '6px 0' }}>Tip: click a cell (shift-click for a range) to leave a note on it. Click a title to read the row.</p>
      )}
      <div role="tabpanel" aria-label={view.name} className={lines ? `fdb-lines-${lines}` : undefined}>
        {view.type === 'table' && <TableView {...common} arrange onUpdateView={updateView} pinned={pinned} onTogglePin={togglePin} cells={cellsApi} />}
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
      {picked.size > 0 && (
        <div className="fdb-selbar" role="status">
          <span>{picked.size} cell{picked.size === 1 ? '' : 's'} · {pickedRows.size} row{pickedRows.size === 1 ? '' : 's'}</span>
          <button type="button" className="go" onClick={startNoteFromPick}>Add a note</button>
          <button type="button" onClick={() => setPicked(new Set())}>Clear</button>
        </div>
      )}
      {peekRow && (
        <RowPanel row={peekRow} schema={schema} index={Math.max(0, peekIndex)} count={shown.length || rows.length}
          onPrev={peekIndex > 0 ? () => setPeekId(shown[peekIndex - 1].id) : null}
          onNext={peekIndex >= 0 && peekIndex < shown.length - 1 ? () => setPeekId(shown[peekIndex + 1].id) : null}
          onClose={() => setPeekId(null)} rowHref={rowHref}
          notes={notesOn ? rowNotes(peekRow.id) : []} onAddNote={notesOn ? startNoteOnRow : null}
          linkFor={(r) => { const u = new URL(location.href); u.hash = `row=${r.id}`; return u.toString() }} />
      )}
      {notesOpen && (
        <div className="fdb-notes" onMouseDown={e => { if (e.target === e.currentTarget) setNotesOpen(false) }}>
          <aside role="dialog" aria-modal="true" aria-label="Notes">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <strong style={{ fontSize: 16, color: 'var(--db-ink)' }}>Notes ({notes.length})</strong>
              <button type="button" className="fdb-btn" onClick={() => setNotesOpen(false)} aria-label="Close">✕</button>
            </div>
            <p className="fdb-count" style={{ margin: '4px 0 8px' }}>Select cells in the table and press “Add a note”. Click a note to see its cells.</p>
            {[...notes].reverse().map(n => (
              <button key={n.id} type="button" className="fdb-note-item" style={n.resolved ? { opacity: 0.6 } : undefined}
                onClick={() => {
                  const keys = new Set()
                  for (const r of n.anchor?.rows || []) for (const p of (n.anchor?.props?.length ? n.anchor.props : colIds)) keys.add(`${r}|${p}`)
                  setPicked(keys); setNotesOpen(false)
                  if (n.anchor?.rows?.length === 1) setPeekId(n.anchor.rows[0])
                }}>
                <div style={{ fontSize: 12.5, color: 'var(--db-mute)' }}><b style={{ color: 'var(--db-ink)' }}>{n.name}</b> · {new Date(n.created_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}{n.resolved ? ' · resolved' : ''}</div>
                <div style={{ fontSize: 12, color: 'var(--db-mute)', margin: '2px 0 4px' }}>{n.anchor?.label}</div>
                <div style={{ fontSize: 14, lineHeight: 1.5, whiteSpace: 'pre-wrap', color: 'var(--db-ink)' }}>{n.body}</div>
              </button>
            ))}
            {!notes.length && <p className="fdb-count">No notes yet.</p>}
          </aside>
        </div>
      )}
      {composer && <NoteComposer label={composer.anchor.label} onClose={() => setComposer(null)} onSubmit={saveNote} />}
    </div>
  )
}
