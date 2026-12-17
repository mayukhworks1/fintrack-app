// Bring a database up to date with a spreadsheet, in place: a Google Sheet
// link (remembered for one-click updates) or an Excel / CSV file. Rows are
// matched by their title; matched rows take the sheet's values, new ones are
// added, and rows no longer in the sheet can go to the Trash.
import { useEffect, useRef, useState } from 'react'
import Modal from '../Modal'
import { api } from '../../services/api'

const SHEET_RE = /docs\.google\.com\/spreadsheets\/d\/[A-Za-z0-9_-]{20,}/

async function fileBody(file) {
  if (/\.xlsx$/i.test(file.name)) {
    const bytes = new Uint8Array(await file.arrayBuffer())
    let bin = ''
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
    return { data: btoa(bin) }
  }
  return { csv: await file.text() }
}

export default function SheetSyncDialog({ open, onClose, dbId, source, onSynced }) {
  const [url, setUrl] = useState('')
  const [tab, setTab] = useState('')
  const [file, setFile] = useState(null)
  const [remove, setRemove] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef(null)

  useEffect(() => {
    if (!open) return
    setUrl(source?.sheet_id ? `https://docs.google.com/spreadsheets/d/${source.sheet_id}/edit` : '')
    setTab(source?.tab || '')
    setRemove(source?.remove_missing !== false)
    setFile(null); setError('')
  }, [open, source])

  const urlOk = SHEET_RE.test(url.trim())
  const ready = Boolean(file) || urlOk

  const submit = async () => {
    setBusy(true); setError('')
    try {
      const body = file ? await fileBody(file) : { url: url.trim() }
      const res = await api.databases.sync(dbId, { ...body, tab: tab.trim() || undefined, remove_missing: remove })
      onSynced?.(res)
      onClose()
    } catch (e) {
      setError(e?.message || 'Could not update from the sheet')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Update from a sheet" width={560} zIndex={3000}
      subtitle="Same page, link and views: rows are matched by their title, changed values are updated and new rows are added."
      footer={
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }} className="fdb">
          <button type="button" className="fdb-btn" onClick={onClose}>Cancel</button>
          <button type="button" className="fdb-btn primary" disabled={!ready || busy} onClick={submit}>
            {busy ? 'Updating…' : 'Update now'}
          </button>
        </div>
      }>
      <div className="fdb" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: 'var(--db-ink)' }}>
          <span style={{ fontWeight: 600 }}>Google Sheet link</span>
          <input className="fdb-input" type="url" inputMode="url" placeholder="https://docs.google.com/spreadsheets/d/…"
            value={url} onChange={e => { setUrl(e.target.value); setFile(null) }} disabled={Boolean(file)}
            aria-invalid={url && !urlOk ? true : undefined} />
          <span style={{ fontSize: 12, color: 'var(--db-mute)' }}>
            The sheet must be shared as “Anyone with the link · Viewer”. The link is remembered, so next time
            it is one click: <b>⟳ Update from sheet</b> in the toolbar.
          </span>
        </label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--db-mute)' }}>
          <span style={{ flex: 1, height: 1, background: 'var(--db-line)' }} />or<span style={{ flex: 1, height: 1, background: 'var(--db-line)' }} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="fdb-btn" style={{ border: '1px solid var(--db-line)' }} onClick={() => fileRef.current?.click()}>
            Choose an Excel (.xlsx) or CSV file
          </button>
          {file && <span style={{ fontSize: 13, color: 'var(--db-ink)' }}>{file.name} <button type="button" className="fdb-btn" onClick={() => setFile(null)} aria-label="Remove the file">✕</button></span>}
          <input ref={fileRef} type="file" hidden accept=".xlsx,.csv,.tsv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) setFile(f) }} />
        </div>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: 'var(--db-ink)' }}>
          <span style={{ fontWeight: 600 }}>Tab <span style={{ fontWeight: 400, color: 'var(--db-mute)' }}>(optional)</span></span>
          <input className="fdb-input" placeholder="By default the tab named like this database" value={tab} onChange={e => setTab(e.target.value)} />
        </label>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13, color: 'var(--db-ink)' }}>
          <input type="checkbox" className="fdb-check" checked={remove} onChange={e => setRemove(e.target.checked)} style={{ marginTop: 2 }} />
          <span>Move rows that are no longer in the sheet to the Trash <span style={{ color: 'var(--db-mute)' }}>(they can be restored)</span></span>
        </label>
        {error && <div role="alert" style={{ fontSize: 13, color: 'var(--db-danger)' }}>{error}</div>}
      </div>
    </Modal>
  )
}
