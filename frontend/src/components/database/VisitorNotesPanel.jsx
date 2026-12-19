// The owner's view of notes visitors left on cells of a shared database:
// who, when, on which cells, and where from (place by IP or, when they chose
// to share it, by the device's location; browser and device; IP; the page
// that linked them). Resolve, reopen or delete a note, or switch notes off.
import { useCallback, useEffect, useState } from 'react'
import Modal from '../Modal'
import { api } from '../../services/api'

function device(ua = '') {
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : ''
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : ''
  const kind = /Mobi|iPhone|Android/.test(ua) ? 'phone' : /iPad|Tablet/.test(ua) ? 'tablet' : 'computer'
  return [br, os && `on ${os}`, `(${kind})`].filter(Boolean).join(' ')
}

const place = (loc = {}) => [loc.city, loc.region, loc.country].filter(Boolean).join(', ')

export default function VisitorNotesPanel({ open, onClose, pageId, rowsById = {}, onCount }) {
  const [state, setState] = useState({ loading: true, notes: [], enabled: true, error: '' })
  const [show, setShow] = useState('open')
  const load = useCallback(() => {
    setState(s => ({ ...s, loading: true, error: '' }))
    api.pages.visitorNotes(pageId)
      .then(r => { setState({ loading: false, notes: r?.notes || [], enabled: r?.enabled !== false, error: '' }); onCount?.((r?.notes || []).filter(n => !n.resolved).length) })
      .catch(e => setState(s => ({ ...s, loading: false, error: e?.message || 'Could not load the notes' })))
  }, [pageId, onCount])
  useEffect(() => { if (open) load() }, [open, load])

  const act = async (fn) => { try { await fn(); load() } catch (e) { setState(s => ({ ...s, error: e?.message || 'That did not work' })) } }
  const list = state.notes.filter(n => (show === 'all' ? true : show === 'open' ? !n.resolved : n.resolved))

  return (
    <Modal open={open} onClose={onClose} title="Visitor notes" width={720} zIndex={3000}
      subtitle="Notes people left on cells of this database's shared page, with where each came from. Only you see the details below the note.">
      <div className="fdb" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {['open', 'resolved', 'all'].map(k => (
            <button key={k} type="button" className={`fdb-btn${show === k ? ' on' : ''}`} onClick={() => setShow(k)}>
              {k === 'open' ? 'Open' : k === 'resolved' ? 'Resolved' : 'All'} ({state.notes.filter(n => (k === 'all' ? true : k === 'open' ? !n.resolved : n.resolved)).length})
            </button>
          ))}
          <label style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
            <input type="checkbox" checked={state.enabled}
              onChange={e => act(() => api.pages.visitorNoteSettings(pageId, e.target.checked))} />
            Visitors can leave notes
          </label>
        </div>
        {state.error && <div role="alert" style={{ color: 'var(--db-danger)', fontSize: 13 }}>{state.error}</div>}
        {state.loading && <div className="fdb-count">Loading…</div>}
        {!state.loading && !list.length && <div className="fdb-count" style={{ padding: '18px 0' }}>No {show === 'all' ? '' : show} notes.</div>}
        {list.map(n => {
          const loc = n.location || {}
          const rows = (n.anchor?.rows || []).map(id => rowsById[id]?.title).filter(Boolean)
          return (
            <article key={n.id} style={{ border: '1px solid var(--db-line)', borderRadius: 12, padding: 12, opacity: n.resolved ? 0.7 : 1 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <strong style={{ color: 'var(--db-ink)' }}>{n.name}</strong>
                {n.email && <a href={`mailto:${n.email}`} style={{ fontSize: 12.5 }}>{n.email}</a>}
                <span style={{ fontSize: 12.5, color: 'var(--db-mute)' }}>{new Date(n.created_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                {n.resolved && <span style={{ fontSize: 12, color: 'var(--db-mute)' }}>· resolved</span>}
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--db-mute)', margin: '2px 0 6px' }}>
                On {n.anchor?.label || 'cells'}{rows.length ? `: ${rows.slice(0, 3).join(' · ')}${rows.length > 3 ? ` +${rows.length - 3}` : ''}` : ''}
              </div>
              <p style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 14, lineHeight: 1.55, color: 'var(--db-ink)' }}>{n.body}</p>
              <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '3px 12px', margin: '10px 0 0', fontSize: 12.5, color: 'var(--db-text)' }}>
                <dt style={{ color: 'var(--db-mute)' }}>Place</dt>
                <dd style={{ margin: 0 }}>
                  {place(loc) || 'Unknown'}{' '}
                  <span style={{ color: 'var(--db-mute)' }}>({loc.source === 'gps' ? `device location${loc.accuracy_m ? `, ±${Math.round(loc.accuracy_m)} m` : ''}` : loc.source === 'ip' ? 'approximate, from the internet connection' : 'not known'})</span>
                  {loc.lat != null && loc.lon != null && (
                    <> · <a href={`https://www.openstreetmap.org/?mlat=${loc.lat}&mlon=${loc.lon}#map=13/${loc.lat}/${loc.lon}`} target="_blank" rel="noopener noreferrer">map</a></>
                  )}
                </dd>
                {loc.isp && <><dt style={{ color: 'var(--db-mute)' }}>Network</dt><dd style={{ margin: 0 }}>{loc.isp}</dd></>}
                <dt style={{ color: 'var(--db-mute)' }}>Device</dt><dd style={{ margin: 0 }}>{device(n.user_agent) || '—'}</dd>
                <dt style={{ color: 'var(--db-mute)' }}>IP</dt><dd style={{ margin: 0, fontFamily: 'ui-monospace, monospace' }}>{n.ip || '—'}</dd>
                {n.referer && <><dt style={{ color: 'var(--db-mute)' }}>Came from</dt><dd style={{ margin: 0, wordBreak: 'break-all' }}>{n.referer}</dd></>}
                {n.visitor_id && <><dt style={{ color: 'var(--db-mute)' }}>Browser id</dt><dd style={{ margin: 0, fontFamily: 'ui-monospace, monospace' }} title="The same id means the same browser left the notes">{n.visitor_id}</dd></>}
              </dl>
              <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
                <button type="button" className="fdb-btn" onClick={() => act(() => api.pages.resolveVisitorNote(pageId, n.id, n.resolved))}>{n.resolved ? 'Reopen' : 'Resolve'}</button>
                <button type="button" className="fdb-btn danger" onClick={() => { if (window.confirm('Delete this note? Visitors will no longer see it.')) act(() => api.pages.deleteVisitorNote(pageId, n.id)) }}>Delete</button>
              </div>
            </article>
          )
        })}
      </div>
    </Modal>
  )
}
