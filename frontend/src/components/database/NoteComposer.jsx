// Leaving a note on the cells a visitor picked. Their name (and email, if
// they give one) is remembered in this browser for the next note. Sharing a
// precise location is their choice; without it the page's owner sees only
// the approximate place their internet connection points to.
import { useEffect, useRef, useState } from 'react'

const WHO_KEY = 'fdb_note_who'
const readWho = () => { try { return JSON.parse(localStorage.getItem(WHO_KEY) || '{}') || {} } catch { return {} } }

const CSS = `
.fdb-nc-back{position:fixed;inset:0;z-index:2100;background:rgba(10,12,20,.45);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);display:grid;place-items:center;padding:16px}
.fdb-nc{width:min(480px,100%);max-height:calc(100dvh - 32px);overflow:auto;background:var(--db-bg);color:var(--db-text);border:1px solid var(--db-line);border-radius:16px;box-shadow:0 24px 64px rgba(0,0,0,.28);padding:18px 18px 16px}
.fdb-nc h3{margin:0 0 4px;font-size:17px;font-weight:700;color:var(--db-ink)}
.fdb-nc .sub{margin:0 0 14px;font-size:12.5px;color:var(--db-mute)}
.fdb-nc label{display:block;font-size:12.5px;font-weight:600;color:var(--db-text);margin:10px 0 4px}
.fdb-nc input[type=text],.fdb-nc input[type=email],.fdb-nc textarea{width:100%;box-sizing:border-box;border:1px solid var(--db-line);border-radius:10px;background:var(--db-input,var(--db-bg));color:var(--db-ink);font:inherit;font-size:14px;padding:9px 11px}
.fdb-nc textarea{min-height:110px;resize:vertical;line-height:1.5}
.fdb-nc .chk{display:flex;gap:8px;align-items:flex-start;font-weight:400;font-size:13px;margin-top:12px}
.fdb-nc .fine{font-size:11.5px;color:var(--db-mute);line-height:1.5;margin:12px 0 0}
.fdb-nc .row{display:flex;gap:8px;justify-content:flex-end;margin-top:14px}
.fdb-nc .err{color:var(--db-danger,#dc2626);font-size:13px;margin-top:10px}
`

export default function NoteComposer({ label, onClose, onSubmit }) {
  const who = readWho()
  const [name, setName] = useState(who.name || '')
  const [email, setEmail] = useState(who.email || '')
  const [body, setBody] = useState('')
  const [gps, setGps] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const textRef = useRef(null)
  useEffect(() => { (who.name ? textRef.current : document.getElementById('fdb-nc-name'))?.focus() }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const position = () => new Promise(resolve => {
    if (!gps || !navigator.geolocation) return resolve(null)
    navigator.geolocation.getCurrentPosition(
      p => resolve({ gps_lat: p.coords.latitude, gps_lon: p.coords.longitude, gps_accuracy: p.coords.accuracy }),
      () => resolve(null), { timeout: 8000, maximumAge: 300000 })
  })

  const submit = async (e) => {
    e.preventDefault()
    if (!name.trim()) { setError('Add your name.'); return }
    if (!body.trim()) { setError('Write your note.'); return }
    setBusy(true); setError('')
    try {
      try { localStorage.setItem(WHO_KEY, JSON.stringify({ name: name.trim(), email: email.trim() })) } catch { /* storage off */ }
      await onSubmit({ name: name.trim(), email: email.trim() || undefined, body: body.trim(), ...(await position()) })
      onClose()
    } catch (err) {
      setError(err?.message || 'The note could not be saved. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fdb-nc-back" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <style>{CSS}</style>
      <form className="fdb-nc" role="dialog" aria-modal="true" aria-label="Add a note" onSubmit={submit}>
        <h3>Add a note</h3>
        <p className="sub">On: {label}</p>
        <label htmlFor="fdb-nc-name">Your name</label>
        <input id="fdb-nc-name" type="text" value={name} maxLength={80} onChange={e => setName(e.target.value)} autoComplete="name" />
        <label htmlFor="fdb-nc-email">Email <span style={{ fontWeight: 400, color: 'var(--db-mute)' }}>(optional, only the owner sees it)</span></label>
        <input id="fdb-nc-email" type="email" value={email} maxLength={200} onChange={e => setEmail(e.target.value)} autoComplete="email" />
        <label htmlFor="fdb-nc-body">Note</label>
        <textarea id="fdb-nc-body" ref={textRef} value={body} maxLength={2000} onChange={e => setBody(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(e) }} placeholder="What should the owner know about these cells?" />
        <label className="chk">
          <input type="checkbox" checked={gps} onChange={e => setGps(e.target.checked)} />
          <span>Share my precise location with the owner (your browser will ask)</span>
        </label>
        <p className="fine">
          Your name, note and the cells it is on are visible to everyone with this link. The owner also sees the
          time, your device and browser, and the approximate place your internet connection points to
          {gps ? ', plus your precise location' : ''}.
        </p>
        {error && <div className="err" role="alert">{error}</div>}
        <div className="row">
          <button type="button" className="fdb-btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="fdb-btn primary" disabled={busy}>{busy ? 'Saving…' : 'Add note'}</button>
        </div>
      </form>
    </div>
  )
}
