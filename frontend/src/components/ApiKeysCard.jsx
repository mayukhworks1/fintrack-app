// Profile → API keys: personal keys for tools and automations (and Claude)
// to work with FinTrack as you. Each key is a revocable sign-in of its own
// and is shown once.
import { useCallback, useEffect, useState } from 'react'
import { KeyRound, Copy, Check, Trash2 } from 'lucide-react'
import { api } from '../services/api'
import { ts } from '../utils/dates'

export default function ApiKeysCard({ Card, SectionLabel }) {
  const [keys, setKeys] = useState(null)
  const [name, setName] = useState('')
  const [days, setDays] = useState(30)
  const [made, setMade] = useState(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const load = useCallback(() => {
    api.apiKeys.list().then(r => setKeys(r?.keys || [])).catch(e => { setKeys([]); setErr(e?.message || '') })
  }, [])
  useEffect(() => { load() }, [load])
  const create = async () => {
    setBusy(true); setErr('')
    try { setMade(await api.apiKeys.create(name.trim(), Number(days))); setName(''); load() }
    catch (e) { setErr(e?.message || 'Could not create the key') }
    finally { setBusy(false) }
  }
  const revoke = async (id) => {
    try { await api.apiKeys.revoke(id); load() } catch (e) { setErr(e?.message || 'Could not revoke') }
  }
  const copy = async () => {
    try { await navigator.clipboard.writeText(made.key); setCopied(true); setTimeout(() => setCopied(false), 2000) } catch { /* select manually */ }
  }
  return (
    <Card>
      <SectionLabel>API keys</SectionLabel>
      <p className="text-xs mb-3" style={{ color: 'var(--text-3)' }}>
        Let a tool or assistant work in FinTrack as you, with your permissions. Revoke a key anytime; it stops at once.
      </p>
      {made && (
        <div className="rounded-xl p-3 mb-3" style={{ background: 'var(--accent-dim, rgba(0,113,227,0.08))', border: '1px solid var(--accent)' }}>
          <p className="text-xs font-semibold mb-1.5" style={{ color: 'var(--text-1)' }}>Copy “{made.name}” now: it is not shown again.</p>
          <div className="flex items-center gap-2">
            <code className="text-[11px] flex-1 min-w-0 break-all p-2 rounded-lg" style={{ background: 'var(--card-bg)', color: 'var(--text-1)' }}>{made.key}</code>
            <button type="button" className="btn-primary text-xs" onClick={copy}>{copied ? <Check size={12} /> : <Copy size={12} />}{copied ? 'Copied' : 'Copy'}</button>
          </div>
          <button type="button" className="btn-ghost text-xs mt-2" onClick={() => setMade(null)}>Done</button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <input className="input text-sm flex-1 min-w-[160px]" placeholder="Name, e.g. Claude" value={name} onChange={e => setName(e.target.value)} maxLength={80} aria-label="Key name" />
        <select className="input text-sm" style={{ width: 120 }} value={days} onChange={e => setDays(e.target.value)} aria-label="Valid for">
          <option value={7}>7 days</option><option value={30}>30 days</option><option value={90}>90 days</option><option value={365}>1 year</option>
        </select>
        <button type="button" className="btn-primary text-sm" disabled={busy || !name.trim()} onClick={create}><KeyRound size={14} />{busy ? 'Creating…' : 'Create key'}</button>
      </div>
      {err && <p role="alert" className="text-xs mb-2" style={{ color: 'var(--fin-negative)' }}>{err}</p>}
      {keys?.length ? keys.map(k => (
        <div key={k.id} className="flex items-center gap-3 py-2 border-b last:border-0" style={{ borderColor: 'var(--border)' }}>
          <KeyRound size={14} style={{ color: 'var(--text-3)' }} aria-hidden="true" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium truncate" style={{ color: 'var(--text-1)' }}>{k.name}</p>
            <p className="text-[11px]" style={{ color: 'var(--text-3)' }}>Created {ts(k.created_at)} · expires {ts(k.expires_at)}{k.last_used_at ? ` · last used ${ts(k.last_used_at)}` : ''}</p>
          </div>
          <button type="button" className="btn-ghost text-xs" onClick={() => revoke(k.id)} aria-label={`Revoke ${k.name}`}><Trash2 size={12} />Revoke</button>
        </div>
      )) : keys && <p className="text-xs" style={{ color: 'var(--text-3)' }}>No API keys yet.</p>}
    </Card>
  )
}
