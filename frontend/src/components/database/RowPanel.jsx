// A row of a shared database, read in full: its title and tags at the top,
// long text as readable sections, short facts in a grid, empty fields left
// out (one click shows them), notes left on the row, and the previous or next
// row a key press away (↑ ↓ or J K). A side panel on a computer, a sheet from
// the bottom on a phone.
import { useEffect, useMemo, useRef, useState } from 'react'
import { PropDisplay } from './PropertyValue'
import { rawValue, valueText, isEmptyValue } from './dbModel'

const TAG_TYPES = new Set(['select', 'multi_select', 'checkbox', 'person'])
const FACT_TYPES = new Set(['number', 'date', 'created_time', 'last_edited_time', 'url', 'email', 'phone'])

const CSS = `
.fdb-rp-back{position:fixed;inset:0;z-index:2000;background:rgba(10,12,20,.42);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);display:flex;justify-content:flex-end;animation:fdb-fade .18s ease}
.fdb-rp{position:relative;display:flex;flex-direction:column;width:min(760px,100%);height:100%;background:var(--db-bg);color:var(--db-text);
  border-left:1px solid var(--db-line);box-shadow:-24px 0 60px rgba(0,0,0,.22);animation:fdb-in .24s cubic-bezier(.32,.72,0,1)}
.fdb-rp-top{display:flex;align-items:center;gap:6px;padding:12px 18px;border-bottom:1px solid var(--db-line);position:sticky;top:0;background:var(--db-bg);z-index:1}
.fdb-rp-top .pos{font-size:12.5px;color:var(--db-mute);margin-right:auto;font-variant-numeric:tabular-nums}
.fdb-rp-ib{display:grid;place-items:center;min-width:34px;height:34px;padding:0 8px;border:1px solid var(--db-line);border-radius:9px;background:var(--db-bg);color:var(--db-text);font:inherit;font-size:13px;cursor:pointer}
.fdb-rp-ib:hover:not(:disabled){background:var(--db-hover)}
.fdb-rp-ib:disabled{opacity:.4;cursor:default}
.fdb-rp-body{flex:1;overflow:auto;padding:22px 26px calc(30px + env(safe-area-inset-bottom))}
.fdb-rp h2{margin:0 0 14px;font-size:24px;line-height:1.25;font-weight:800;color:var(--db-ink);letter-spacing:-.01em}
.fdb-rp-tags{display:flex;flex-wrap:wrap;gap:14px 22px;margin:0 0 20px;padding:0 0 18px;border-bottom:1px solid var(--db-line)}
.fdb-rp-tags>div{min-width:0}
.fdb-rp-l{display:block;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--db-mute);margin-bottom:5px}
.fdb-rp-tags .fdb-cell,.fdb-rp-facts .fdb-cell{padding:0;min-height:0;cursor:default}
.fdb-rp-tags .fdb-cell:hover,.fdb-rp-facts .fdb-cell:hover,.fdb-rp-sec .fdb-cell:hover{background:none}
.fdb-rp-facts{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:14px;margin:0 0 22px}
.fdb-rp-sec{margin:0 0 20px}
.fdb-rp-sec .txt{font-size:15px;line-height:1.65;color:var(--db-ink);white-space:pre-wrap;word-break:break-word}
.fdb-rp-sec .fdb-cell{padding:0;cursor:default;font-size:15px;line-height:1.65}
.fdb-rp-empty{font-size:12.5px;color:var(--db-mute);margin:6px 0 22px}
.fdb-rp-empty button{border:0;background:none;color:var(--db-accent);font:inherit;cursor:pointer;padding:0;text-decoration:underline;text-underline-offset:3px}
.fdb-rp-notes{border-top:1px solid var(--db-line);padding-top:16px}
.fdb-rp-note{border:1px solid var(--db-line);border-radius:12px;padding:10px 12px;margin:8px 0}
.fdb-rp-note .who{font-size:12.5px;color:var(--db-mute)}
.fdb-rp-note .who b{color:var(--db-ink)}
.fdb-rp-note p{margin:4px 0 0;font-size:14px;line-height:1.55;white-space:pre-wrap;color:var(--db-ink)}
@keyframes fdb-in{from{transform:translateX(28px);opacity:0}to{transform:none;opacity:1}}
@keyframes fdb-up{from{transform:translateY(40px);opacity:0}to{transform:none;opacity:1}}
@keyframes fdb-fade{from{opacity:0}to{opacity:1}}
@media (max-width:640px){
  .fdb-rp-back{align-items:flex-end}
  .fdb-rp{width:100%;height:92dvh;border-left:0;border-radius:18px 18px 0 0;animation-name:fdb-up}
  .fdb-rp-body{padding:16px 16px calc(28px + env(safe-area-inset-bottom))}
  .fdb-rp h2{font-size:20px}
}
@media (prefers-reduced-motion:reduce){.fdb-rp,.fdb-rp-back{animation:none}}
`

const ago = (iso) => {
  const t = new Date(iso).getTime()
  if (!Number.isFinite(t)) return ''
  const s = Math.max(0, (Date.now() - t) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
}

export default function RowPanel({ row, schema, index, count, onPrev, onNext, onClose, rowHref, notes = [], onAddNote, linkFor }) {
  const [showEmpty, setShowEmpty] = useState(false)
  const [copied, setCopied] = useState(false)
  const closeRef = useRef(null)
  const bodyRef = useRef(null)

  useEffect(() => { closeRef.current?.focus() }, [])
  useEffect(() => { bodyRef.current?.scrollTo?.(0, 0) }, [row.id])
  useEffect(() => {
    const onKey = (e) => {
      if (e.target.closest?.('input, textarea, select')) return
      if (e.key === 'Escape') { e.preventDefault(); onClose() }
      else if (e.key === 'ArrowDown' || e.key === 'j') { if (onNext) { e.preventDefault(); onNext() } }
      else if (e.key === 'ArrowUp' || e.key === 'k') { if (onPrev) { e.preventDefault(); onPrev() } }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, onNext, onPrev])

  const { tags, facts, texts, empty } = useMemo(() => {
    const out = { tags: [], facts: [], texts: [], empty: [] }
    for (const p of schema.properties) {
      if (p.type === 'title') continue
      const v = rawValue(row, p)
      const blank = p.type === 'checkbox' ? false : isEmptyValue(v) || !String(valueText(row, p) || '').trim()
      if (blank) { out.empty.push(p); continue }
      if (TAG_TYPES.has(p.type)) out.tags.push(p)
      else if (FACT_TYPES.has(p.type)) out.facts.push(p)
      else if (String(valueText(row, p)).length <= 40) out.facts.push(p)
      else out.texts.push(p)
    }
    return out
  }, [row, schema])

  const copyLink = async () => {
    try { await navigator.clipboard.writeText(linkFor(row)); setCopied(true); setTimeout(() => setCopied(false), 1600) } catch { /* no clipboard */ }
  }
  const href = rowHref?.(row)

  return (
    <div className="fdb-rp-back" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <style>{CSS}</style>
      <aside className="fdb-rp" role="dialog" aria-modal="true" aria-label={row.title || 'Row'}>
        <div className="fdb-rp-top">
          <span className="pos">Row {index + 1} of {count}</span>
          <button type="button" className="fdb-rp-ib" onClick={onPrev} disabled={!onPrev} aria-label="Previous row" title="Previous row (↑)">↑</button>
          <button type="button" className="fdb-rp-ib" onClick={onNext} disabled={!onNext} aria-label="Next row" title="Next row (↓)">↓</button>
          {linkFor && <button type="button" className="fdb-rp-ib" onClick={copyLink} title="Copy a link to this row">{copied ? 'Copied' : 'Copy link'}</button>}
          {href && <a className="fdb-rp-ib" href={href} style={{ textDecoration: 'none' }}>Open page ↗</a>}
          <button ref={closeRef} type="button" className="fdb-rp-ib" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="fdb-rp-body" ref={bodyRef}>
          <h2>{row.icon ? `${row.icon} ` : ''}{row.title || 'Untitled'}</h2>
          {tags.length > 0 && (
            <div className="fdb-rp-tags">
              {tags.map(p => (
                <div key={p.id}><span className="fdb-rp-l">{p.name}</span><PropDisplay prop={p} row={row} /></div>
              ))}
            </div>
          )}
          {facts.length > 0 && (
            <div className="fdb-rp-facts">
              {facts.map(p => (
                <div key={p.id}><span className="fdb-rp-l">{p.name}</span><PropDisplay prop={p} row={row} /></div>
              ))}
            </div>
          )}
          {texts.map(p => (
            <section key={p.id} className="fdb-rp-sec">
              <span className="fdb-rp-l">{p.name}</span>
              <div className="txt">{valueText(row, p)}</div>
            </section>
          ))}
          {empty.length > 0 && (showEmpty ? (
            <div className="fdb-rp-facts">
              {empty.map(p => <div key={p.id}><span className="fdb-rp-l">{p.name}</span><span style={{ color: 'var(--db-mute)', fontSize: 13 }}>—</span></div>)}
            </div>
          ) : (
            <p className="fdb-rp-empty">
              {empty.length} empty field{empty.length === 1 ? '' : 's'} ({empty.map(p => p.name).join(', ')}) ·{' '}
              <button type="button" onClick={() => setShowEmpty(true)}>show</button>
            </p>
          ))}
          {(onAddNote || notes.length > 0) && (
            <section className="fdb-rp-notes" aria-label="Notes">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span className="fdb-rp-l" style={{ margin: 0 }}>Notes on this row ({notes.length})</span>
                {onAddNote && <button type="button" className="fdb-rp-ib" onClick={() => onAddNote(row)}>+ Add a note</button>}
              </div>
              {notes.map(n => (
                <div key={n.id} className="fdb-rp-note" style={n.resolved ? { opacity: 0.6 } : undefined}>
                  <div className="who"><b>{n.name}</b> · {ago(n.created_at)}{n.anchor?.label ? ` · ${n.anchor.label}` : ''}{n.resolved ? ' · resolved' : ''}</div>
                  <p>{n.body}</p>
                </div>
              ))}
              {!notes.length && <p className="fdb-rp-empty" style={{ marginTop: 8 }}>No notes yet. Select cells in the table, or add one here.</p>}
            </section>
          )}
        </div>
      </aside>
    </div>
  )
}
