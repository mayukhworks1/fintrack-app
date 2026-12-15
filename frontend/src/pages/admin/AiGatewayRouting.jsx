// AI gateway › Routing & fallbacks: the global default chain, the circuit
// breaker and its bench, then each task's own chain.
import { useState } from 'react'
import { Loader2, RotateCcw, Moon, Save, ShieldCheck, History, CheckCircle2, XCircle } from 'lucide-react'
import { api } from '../../services/api'
import { useToast } from '../../context/ToastContext'
import { useConfirm } from '../../context/ConfirmContext'
import { Badge } from './ui'
import { EmptyState, Field, Notice, WarningList, agoText, istStamp, num, useDomId } from './AiGatewayShared'
import { RouteEditor, routeProblem, sameRoute, toPayload, withIds } from './AiGatewayRouteEditor'
import { AiGatewayTasks } from './AiGatewayTasks'

// "in 4 min" for a time still ahead.
function untilText(iso) {
  const left = new Date(iso).getTime() - Date.now()
  if (!Number.isFinite(left)) return '—'
  if (left <= 60000) return 'within a minute'
  return `in ${Math.ceil(left / 60000)} min`
}

export function AiGatewayRouting({ data, labels, readOnly, onChanged }) {
  return (
    <div className="space-y-4">
      <LastUsed activity={data.activity} labels={labels} defaultRoute={data.default_route || []} />
      <DefaultChain data={data} readOnly={readOnly} onChanged={onChanged} />
      <Breaker data={data} labels={labels} readOnly={readOnly} onChanged={onChanged} />
      <AiGatewayTasks tasks={data.tasks || []} providers={data.providers || []} catalog={data.catalog || []}
        v2={Boolean(data.v2)} defaultRoute={data.default_route || []} labels={labels} readOnly={readOnly} onChanged={onChanged}
        activity={data.activity} />
    </div>
  )
}

// Which provider and model answered last, and the latest calls with the
// priority each was answered at, so a fallback in action is plain to see.
function LastUsed({ activity, labels, defaultRoute }) {
  const uid = useDomId()
  if (!activity) return null
  const last = activity.last_answer
  const recent = activity.recent || []
  const name = (c) => `${labels[c.provider] || c.provider} · ${c.model}`
  const p = (c) => {
    if (c.attempt) return `P${c.attempt}`
    const i = defaultRoute.findIndex(s => s.provider === c.provider && s.model === c.model)
    return i >= 0 ? `P${i + 1}` : null
  }
  return (
    <section className="card space-y-3" aria-labelledby={`${uid}-title`}>
      <div className="flex flex-wrap items-center gap-2">
        <History size={15} aria-hidden="true" style={{ color: 'var(--accent)' }} />
        <h3 id={`${uid}-title`} className="text-sm font-semibold" style={{ color: 'var(--text-1)' }}>Last used</h3>
      </div>
      {!last ? (
        <p className="text-xs" style={{ color: 'var(--text-3)' }}>No AI request has been answered in the last 30 days.</p>
      ) : (
        <div className="rounded-lg px-3 py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1"
          style={{ background: 'var(--accent-dim)', border: '1px solid var(--accent-soft)' }}>
          {p(last) && <span className="text-[11px] font-bold px-1.5 py-0.5 rounded-md" style={{ background: 'var(--accent)', color: '#fff' }}>{p(last)}</span>}
          <span className="text-sm font-semibold break-all" style={{ color: 'var(--text-1)' }}>{name(last)}</span>
          <span className="text-xs" style={{ color: 'var(--text-2)' }} title={istStamp(last.at)}>
            answered {agoText(last.at)}{last.task_label ? ` · ${last.task_label}` : ''}{last.latency_ms != null ? ` · ${(last.latency_ms / 1000).toFixed(1)} s` : ''}
          </span>
          {last.attempt > 1 && (
            <span className="text-xs" style={{ color: 'var(--fin-warning)' }}>
              Fell back: P1{last.attempt > 2 ? `–P${last.attempt - 1}` : ''} did not answer
            </span>
          )}
        </div>
      )}
      {recent.length > 0 && (
        <div className="rounded-lg border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
          <p className="text-[11px] font-semibold px-3 py-1.5" style={{ color: 'var(--text-3)', borderBottom: '1px solid var(--border)' }}>Latest calls</p>
          <ul>
            {recent.map((c, i) => {
              const ok = c.status === 'ok'
              return (
                <li key={i} className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 px-3 py-1.5 text-xs"
                  style={i ? { borderTop: '1px solid var(--border)' } : undefined}>
                  {ok ? <CheckCircle2 size={13} aria-label="Answered" style={{ color: 'var(--fin-positive)' }} />
                      : <XCircle size={13} aria-label="Failed" style={{ color: 'var(--fin-negative)' }} />}
                  {p(c) && <span className="text-[10px] font-bold px-1 rounded" style={{ border: '1px solid var(--border)', color: 'var(--text-2)' }}>{p(c)}</span>}
                  <span className="font-medium break-all" style={{ color: 'var(--text-1)' }}>{name(c)}</span>
                  <span style={{ color: 'var(--text-3)' }}>{c.task_label || ''}</span>
                  <span className="ml-auto" style={{ color: 'var(--text-3)' }} title={istStamp(c.at)}>{agoText(c.at)}</span>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </section>
  )
}

function DefaultChain({ data, readOnly, onChanged }) {
  const toast = useToast()
  const uid = useDomId()
  const saved = data.default_route || []
  const [route, setRoute] = useState(() => withIds(saved))
  const [busy, setBusy] = useState('')
  const [seen, setSeen] = useState(saved)
  // A refresh with a different saved chain replaces an untouched editor.
  if (seen !== saved) {
    setSeen(saved)
    if (sameRoute(route, seen)) setRoute(withIds(saved))
  }

  const problem = routeProblem(route)
  const dirty = !sameRoute(route, saved)
  const builtIn = data.builtin_default_route || []

  const save = async (value, kind) => {
    setBusy(kind)
    try {
      const res = await api.admin.aiGateway.saveDefaultRoute(value)
      if (res?.default_route) setRoute(withIds(res.default_route))
      toast(value === null ? 'Priority back to the built-in order' : 'Priority order saved', 'success')
      onChanged()
    } catch (e) {
      toast(e.message || 'Could not save the priority order', 'error')
    } finally {
      setBusy('')
    }
  }

  return (
    <section className="card space-y-3" aria-labelledby={`${uid}-title`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={`${uid}-title`} className="text-sm font-semibold" style={{ color: 'var(--text-1)' }}>Provider priority</h3>
            <Badge color={data.default_route_custom ? 'blue' : 'default'}>{data.default_route_custom ? 'Saved' : 'Built-in'}</Badge>
          </div>
          <p className="text-xs mt-0.5 leading-relaxed max-w-3xl" style={{ color: 'var(--text-3)' }}>
            P1 answers every AI request. If it fails, times out, is over a limit or is benched, P2 takes over, then P3, and so on.
            Tasks without their own order use this one, and tasks with their own order fall back to it last.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <button type="button" className="btn-ghost text-xs px-2.5 py-1" disabled={readOnly || Boolean(busy) || !data.default_route_custom}
            onClick={() => save(null, 'reset')}>
            {busy === 'reset' ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <RotateCcw size={12} aria-hidden="true" />} Use built-in
          </button>
          <button type="button" className="btn-primary text-xs px-2.5 py-1" disabled={readOnly || Boolean(busy) || !dirty || Boolean(problem)}
            onClick={() => save(toPayload(route), 'save')}>
            {busy === 'save' ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Save size={12} aria-hidden="true" />} Save order
          </button>
        </div>
      </div>
      <WarningList warnings={data.default_route_warnings} />
      <RouteEditor uid={uid} route={route} setRoute={setRoute} providers={data.providers || []} catalog={data.catalog || []}
        maxSteps={data.max_route_steps || undefined} activity={data.activity} />
      {!data.default_route_custom && builtIn.length > 0 && (
        <p className="text-[11px]" style={{ color: 'var(--text-3)' }}>Built in: {builtIn.map(s => s.model).join(' → ')}.</p>
      )}
      {problem && dirty && <Notice tone="error">{problem}</Notice>}
    </section>
  )
}

function Breaker({ data, labels, readOnly, onChanged }) {
  const toast = useToast()
  const confirm = useConfirm()
  const uid = useDomId()
  const b = data.breaker || { failures: 3, minutes: 5, benched: [] }
  const [failures, setFailures] = useState(String(b.failures))
  const [minutes, setMinutes] = useState(String(b.minutes))
  const [busy, setBusy] = useState('')

  const f = /^\d+$/.test(failures.trim()) ? Number(failures) : NaN
  const m = /^\d+$/.test(minutes.trim()) ? Number(minutes) : NaN
  const problem = !(f >= 1 && f <= 100) ? 'Failures in a row: a whole number from 1 to 100.'
    : !(m >= 0 && m <= 1440) ? 'Minutes on the bench: 0 (breaker off) to 1440.' : null
  const dirty = f !== b.failures || m !== b.minutes
  const benched = b.benched || []

  const save = async () => {
    setBusy('save')
    try {
      const patch = {}
      if (f !== b.failures) patch.failures = f
      if (m !== b.minutes) patch.minutes = m
      await api.admin.aiGateway.saveBreaker(patch)
      toast('Circuit breaker saved', 'success')
      onChanged()
    } catch (e) {
      toast(e.message || 'Could not save the circuit breaker', 'error')
    } finally {
      setBusy('')
    }
  }

  const reset = async (target, name) => {
    if (!target) {
      const ok = await confirm({
        title: 'Take everything off the bench?',
        message: 'Every benched provider and model goes back to its place in the chains at once, even if it is still failing.',
        confirmLabel: 'Clear the bench',
        tone: 'default',
      })
      if (!ok) return
    }
    setBusy(`reset:${target || 'all'}`)
    try {
      await api.admin.aiGateway.resetBench(target)
      toast(target ? `${name} is back in its chains` : 'Bench cleared', 'success')
      onChanged()
    } catch (e) {
      toast(e.message || 'Could not clear the bench', 'error')
    } finally {
      setBusy('')
    }
  }

  return (
    <section className="card space-y-3" aria-labelledby={`${uid}-title`}>
      <div>
        <h3 id={`${uid}-title`} className="text-sm font-semibold" style={{ color: 'var(--text-1)' }}>Circuit breaker</h3>
        <p className="text-xs mt-0.5 leading-relaxed max-w-3xl" style={{ color: 'var(--text-3)' }}>
          A provider or model that fails this many times in a row is benched: it moves to the end of every chain for a few
          minutes, then gets another try on its own. A benched step is still tried if nothing before it answers.
          A network failure, a server error or a refused key counts against the whole provider; anything else against the model.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Failures in a row" htmlFor={`${uid}-f`} className="w-40">
          <input id={`${uid}-f`} inputMode="numeric" value={failures} onChange={e => setFailures(e.target.value)} className="input text-sm" />
        </Field>
        <Field label="Minutes on the bench" htmlFor={`${uid}-m`} className="w-40">
          <input id={`${uid}-m`} inputMode="numeric" value={minutes} onChange={e => setMinutes(e.target.value)} className="input text-sm" />
        </Field>
        <button type="button" className="btn-secondary text-xs px-3 py-2" onClick={save}
          disabled={readOnly || !dirty || Boolean(problem) || Boolean(busy)}>
          {busy === 'save' && <Loader2 size={12} className="animate-spin" aria-hidden="true" />} Save
        </button>
      </div>
      {problem && <Notice tone="error">{problem}</Notice>}
      {b.minutes === 0 && <Notice tone="warn">The breaker is off: failing providers and models keep their place in every chain.</Notice>}

      <div className="rounded-lg border" style={{ borderColor: 'var(--border)' }}>
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2" style={{ borderBottom: benched.length ? '1px solid var(--border)' : undefined }}>
          <p className="text-xs font-semibold" style={{ color: 'var(--text-2)' }}>On the bench now ({num(benched.length)})</p>
          {benched.length > 1 && (
            <button type="button" className="btn-ghost text-xs px-2 py-1" onClick={() => reset(null)} disabled={Boolean(busy)}>Clear all</button>
          )}
        </div>
        {!benched.length ? (
          <EmptyState icon={ShieldCheck} title="Nothing is benched">Every provider and model keeps its place in the chains.</EmptyState>
        ) : (
          <ul>
            {benched.map((e, i) => {
              const name = `${labels[e.provider] || e.provider}${e.model ? ` · ${e.model}` : ''}`
              return (
                <li key={e.target} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2 text-xs"
                  style={i ? { borderTop: '1px solid var(--border)' } : undefined}>
                  <div className="min-w-0 space-y-0.5">
                    <p className="flex flex-wrap items-center gap-1.5" style={{ color: 'var(--text-1)' }}>
                      <Moon size={12} aria-hidden="true" style={{ color: 'var(--fin-warning)' }} />
                      <span className="font-semibold break-all">{name}</span>
                      <Badge color="amber">{e.kind}</Badge>
                    </p>
                    <p style={{ color: 'var(--text-3)' }} title={istStamp(e.until)}>
                      {num(e.failures)} failures in a row · back {untilText(e.until)}
                      {e.last_error ? ` · last: ${e.last_error}` : ''}
                    </p>
                  </div>
                  <button type="button" className="btn-secondary text-xs px-2 py-1" disabled={Boolean(busy)}
                    onClick={() => reset(e.target, name)} aria-label={`Take ${name} off the bench`}>
                    {busy === `reset:${e.target}` && <Loader2 size={12} className="animate-spin" aria-hidden="true" />} Back in now
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </section>
  )
}
