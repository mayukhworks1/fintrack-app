import { getDeviceHintHeader, currentDeviceHint } from '../utils/deviceInfo'
import { getViewUnlock, viewUnlockHeader } from '../utils/viewUnlock'

const BASE_URL = import.meta.env.VITE_API_URL || ''
/** Absolute base URL for the API — needed when constructing non-fetch connections
 *  like EventSource that don't go through the request() helper. */
export const API_BASE_URL = BASE_URL
const TIMEOUT_MS = 20_000
const AI_TIMEOUT_MS = 90_000  // AI endpoints can take longer

// ── Eagerly resolve the device hint once at module load so it's ready
// on the first request. After this the value is cached for the session.
let _deviceHint = ''
getDeviceHintHeader().then(h => { _deviceHint = h }).catch(() => {})

// ── Auth token helpers ───────────────────────────────────────────────────
// Token is an opaque HMAC-signed string from the backend. We send it via
// Authorization: Bearer. The password is NEVER stored client-side.
const TOKEN_KEY = 'fintrack-auth-token'
export function getAuthToken() {
  try { return localStorage.getItem(TOKEN_KEY) || '' } catch { return '' }
}
export function setAuthToken(t) {
  _clientCache.clear()
  try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY) } catch {}
}
export function clearAuthToken() {
  _clientCache.clear()
  setAuthToken('')
}

// ── In-flight request dedupe ──────────────────────────────────────────────
// Polling hooks across multiple mounted components frequently fire the
// SAME GET in parallel (e.g. /api/projects/summary from Dashboard + /exec
// + Analytics every 10s). We coalesce identical concurrent reads so the
// network and backend only see one request — all subscribers share the
// same promise.
//
// Only safe-method requests (GET) are deduped. Anything with a body or
// non-GET method bypasses entirely (mutations must not share promises).
// Requests with an external `signal` also bypass — the caller wants
// independent cancellation control.
const _inflight = new Map()  // key -> Promise

function _dedupeKey(method, path, fresh = false) { return `${method} ${path} ${fresh ? 'fresh' : 'cached'}` }

async function _dedupedFetch(method, path, runner, externalSignal, fresh = false) {
  if (method !== 'GET' || externalSignal) return runner()
  const key = _dedupeKey(method, path, fresh)
  const existing = _inflight.get(key)
  if (existing) return existing
  const promise = runner().finally(() => _inflight.delete(key))
  _inflight.set(key, promise)
  return promise
}

// ── Client-side memory cache ───────────────────────────────────────────────
// Use a short-lived stale cache for GET reads so route changes and remounts
// feel instant. Manual refresh paths pass `fresh: true`, which bypasses this.
// This keeps first paint fast while preserving a truthful "Refresh means live"
// contract.
const _clientCache = new Map()  // path → { data, ts }
const _CLIENT_TTL  = 8_000      // 8 s

function _ccGet(path, ttl = _CLIENT_TTL) {
  const e = _clientCache.get(path)
  if (!e) return null
  if (Date.now() - e.ts > ttl) { _clientCache.delete(path); return null }
  return e.data
}
function _ccSet(path, data) { _clientCache.set(path, { data, ts: Date.now() }) }

/** Bust all cached entries whose key starts with `prefix`. Call after any
 *  mutation that invalidates a list (create / update / delete). */
export function clientCacheBust(prefix) {
  for (const k of _clientCache.keys()) if (k.startsWith(prefix)) _clientCache.delete(k)
}

function bustInvoiceReads() {
  clientCacheBust('/api/invoices')
}

function bustWebInvoiceReads() {
  clientCacheBust('/api/web-invoices')
}

function bustWebProjectReads() {
  clientCacheBust('/api/web-projects')
}

// ── Error bodies ──────────────────────────────────────────────────────────
// Errors arrive in four shapes: the backend's envelope { error: { message } },
// a few admin routes' { error: "..." }, older { detail: "..." }, and FastAPI's
// 422 { detail: [{ loc, msg }, ...] }. Handing that array to new Error()
// showed users "[object Object]"; ignoring a string `error` showed "HTTP 503".
function _validationIssue(item) {
  if (typeof item === 'string') return item
  if (!item || typeof item !== 'object') return ''
  const msg = String(item.msg || item.message || '').replace(/^Value error, /, '')
  const loc = Array.isArray(item.loc) ? item.loc.filter(p => !['body', 'query', 'path'].includes(p)) : []
  const field = loc.join('.').replace(/_/g, ' ')
  return field && msg ? `${field}: ${msg}` : msg
}

export function apiErrorMessage(body, status) {
  const error = body?.error
  if (error && typeof error === 'object' && error.message) return String(error.message)
  if (typeof error === 'string' && error.trim()) return error
  const detail = body?.detail
  if (Array.isArray(detail)) {
    const issues = detail.map(_validationIssue).filter(Boolean)
    if (issues.length) return issues.join('; ')
  } else if (typeof detail === 'string' && detail.trim()) {
    return detail
  } else if (detail && typeof detail === 'object' && detail.message) {
    return String(detail.message)
  }
  if (typeof body?.message === 'string' && body.message.trim()) return body.message
  return `HTTP ${status}`
}

// Worth another attempt: no HTTP response at all (network failure), a 5xx
// other than 501, or 429. Any other 4xx is an answer, and asking again cannot
// change it.
function _isRetryable(err) {
  const status = err?.status
  if (status == null) return true
  return status === 429 || (status >= 500 && status !== 501)
}

// ── Retry-capable fetch with timeout ──────────────────────────────────────
// If options.signal is provided (external AbortController), the caller owns
// cancellation — retries are disabled and the timeout is extended.
async function request(path, options = {}, retries = 2) {
  const { signal: externalSignal, timeout, fresh = false, cacheTtl = _CLIENT_TTL, ...rest } = options
  const method = (rest.method || 'GET').toUpperCase()
  const skipClientCache = path.startsWith('/api/admin') || path === '/api/auth/verify'

  if (method === 'GET' && !externalSignal && !fresh && !skipClientCache) {
    const cached = _ccGet(path, cacheTtl)
    if (cached !== null) return cached
  }

  // Coalesce identical concurrent GETs across the app
  const data = await _dedupedFetch(method, path, () =>
    _doRequest(path, { signal: externalSignal, timeout, fresh: fresh || skipClientCache, cacheTtl, ...rest }, retries), externalSignal, fresh || skipClientCache)
  return data
}

async function requestBlob(path, options = {}) {
  const { signal: externalSignal, timeout, headers: extraHeaders, ...rest } = options
  const controller = new AbortController()
  const timeoutMs = timeout || TIMEOUT_MS
  const timer = setTimeout(() => controller.abort('timeout'), timeoutMs)
  let externalAborted = false
  const onExternalAbort = () => { externalAborted = true; controller.abort('external') }
  if (externalSignal) {
    if (externalSignal.aborted) { externalAborted = true; controller.abort('external') }
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  try {
    const token = getAuthToken()
    const authHeader = token ? { Authorization: `Bearer ${token}` } : {}
    if (!_deviceHint) {
      try { _deviceHint = await getDeviceHintHeader() } catch {}
    }
    const _hint = currentDeviceHint() || _deviceHint   // live: gains geo once it arrives
    const hintHeader = _hint ? { 'X-Client-Hint': _hint } : {}
    const contentType = extraHeaders === null ? {} : { 'Content-Type': 'application/json' }
    const res = await fetch(`${BASE_URL}${path}`, {
      headers: { ...contentType, ...authHeader, ...hintHeader, ...(extraHeaders || {}) },
      signal: controller.signal,
      ...rest,
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: res.statusText }))
      throw new Error(apiErrorMessage(err, res.status))
    }
    const blob = await res.blob()
    return {
      blob,
      filename: res.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] || null,
      contentType: res.headers.get('content-type') || blob.type || 'application/octet-stream',
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      if (externalAborted) {
        const e = new Error('Request cancelled')
        e.name = 'AbortError'
        throw e
      }
      throw new Error('Request timed out — check your connection')
    }
    throw err
  } finally {
    clearTimeout(timer)
    if (externalSignal) externalSignal.removeEventListener?.('abort', onExternalAbort)
  }
}

async function _doRequest(path, options = {}, retries = 2) {
  const { signal: externalSignal, timeout, fresh = false, cacheTtl = _CLIENT_TTL, headers: extraHeaders, ...rest } = options
  const method = (rest.method || 'GET').toUpperCase()
  if (method !== 'GET') retries = 0
  const controller = new AbortController()
  const timeoutMs = timeout || TIMEOUT_MS
  const timer = setTimeout(() => controller.abort('timeout'), timeoutMs)

  // Link external signal: if caller aborts, abort our controller too
  let externalAborted = false
  const onExternalAbort = () => { externalAborted = true; controller.abort('external') }
  if (externalSignal) {
    if (externalSignal.aborted) { externalAborted = true; controller.abort('external') }
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    retries = 0
  }

  try {
    const token = getAuthToken()
    const authHeader = token ? { Authorization: `Bearer ${token}` } : {}
    // Lazy-resolve the device hint if it wasn't ready at module load.
    if (!_deviceHint) {
      try { _deviceHint = await getDeviceHintHeader() } catch {}
    }
    const _hint = currentDeviceHint() || _deviceHint   // live: gains geo once it arrives
    const hintHeader = _hint ? { 'X-Client-Hint': _hint } : {}
    // extraHeaders===null means "no Content-Type" (multipart — let browser set boundary).
    // extraHeaders===undefined/object means merge into defaults.
    const contentType = extraHeaders === null ? {} : { 'Content-Type': 'application/json' }
    const res = await fetch(`${BASE_URL}${path}`, {
      headers: { ...contentType, ...authHeader, ...hintHeader, ...(extraHeaders || {}) },
      signal: controller.signal,
      ...rest,
    })

    // Auto-logout on 401 from a protected endpoint (token expired / revoked).
    // Only when the rejected token is still the stored one: a request sent with
    // an older token (an impersonation that was just exited, a session already
    // logged out) must not wipe the token that replaced it.
    if (res.status === 401 && token && getAuthToken() === token) {
      clearAuthToken()
      window.dispatchEvent(new CustomEvent('fintrack:auth-expired'))
      // Redirect to login with message after a brief delay to allow context cleanup
      setTimeout(() => {
        if (window.location.pathname !== '/login') {
          window.location.href = '/login?reason=session-expired'
        }
      }, 100)
    }

    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: res.statusText }))
      // Backend wraps errors as { error: { code, type, message, request_id } }
      // Older endpoints return { detail: "..." }; see apiErrorMessage.
      const e = new Error(apiErrorMessage(err, res.status))
      e.status     = res.status
      e.requestId  = err?.error?.request_id
      e.errorType  = err?.error?.type
      // A structured refusal ({ code: 'conflict', current }) keeps its code.
      const raw = err?.error?.detail ?? err?.detail
      const detail = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
      if (detail?.code) e.code = detail.code
      if (detail?.current) e.current = detail.current
      // Older servers flattened such a refusal to its Python text,
      // "{'code': 'conflict', 'message': '…', …}": recover the code and words.
      const flat = /^\{'code': '(\w+)'/.exec(e.message)
      if (flat) {
        e.code = e.code || flat[1]
        const said = /'message': (['"])(.*?)\1, '/.exec(e.message)
        if (said) e.message = said[2]
      }
      throw e
    }

    if (res.status === 204) return null
    const data = await res.json()
    if (method === 'GET' && !fresh) _ccSet(path, data)
    return data

  } catch (err) {
    if (err.name === 'AbortError') {
      if (externalAborted) {
        const e = new Error('Request cancelled')
        e.name = 'AbortError'
        throw e
      }
      throw new Error('Request timed out — check your connection')
    }
    // Retry inside this attempt, not through request(): a GET is registered in
    // _inflight until its promise settles, so request() would hand the retry
    // its own pending promise to await — it never settled, and every later
    // identical GET joined it until a page reload.
    if (retries > 0 && _isRetryable(err)) {
      await new Promise(r => setTimeout(r, 600))
      return _doRequest(path, options, retries - 1)
    }
    throw err
  } finally {
    clearTimeout(timer)
    if (externalSignal) externalSignal.removeEventListener?.('abort', onExternalAbort)
  }
}

// ── Page reads and writes ─────────────────────────────────────────────────
// A page write leaves every cached page read stale (lists, the page itself,
// its context), whether it succeeded or not.
function pageWrite(promise) {
  return promise.then(
    (r) => { clientCacheBust('/api/pages'); return r },
    (e) => { clientCacheBust('/api/pages'); throw e },
  )
}

// A GET that reports whether anything changed. With the ETag of the copy
// held, the server answers 304 and nothing is parsed. Where the ETag header
// is not readable (cross-origin without it exposed) the browser's own cache
// still revalidates, and the caller compares what came back.
async function conditionalGet(path, etag, signal) {
  const token = getAuthToken()
  const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}) }
  if (etag) headers['If-None-Match'] = etag
  const _hint = currentDeviceHint() || _deviceHint
  if (_hint) headers['X-Client-Hint'] = _hint
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort('timeout'), TIMEOUT_MS)
  // A caller's signal cancels the request; it then rejects with an AbortError.
  let cancelled = false
  const onAbort = () => { cancelled = true; controller.abort('external') }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const res = await fetch(`${BASE_URL}${path}`, { headers, signal: controller.signal })
    if (res.status === 304) return { notModified: true, etag }
    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: res.statusText }))
      const e = new Error(apiErrorMessage(err, res.status))
      e.status = res.status
      throw e
    }
    return { data: await res.json(), etag: res.headers.get('ETag') || null }
  } catch (err) {
    if (err?.name === 'AbortError') {
      if (cancelled) {
        const e = new Error('Request cancelled')
        e.name = 'AbortError'
        throw e
      }
      throw new Error('Request timed out — check your connection')
    }
    throw err
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

function queryString(params = {}) {
  const q = new URLSearchParams()
  Object.entries(params).forEach(([k, v]) => v != null && v !== '' && v !== false && q.set(k, v === true ? '1' : v))
  return q.toString()
}

// ── API surface ───────────────────────────────────────────────────────────
export const api = {
  projects: {
    list: (params = {}) => {
      const { fresh, cacheTtl, ...queryParams } = params
      const q = new URLSearchParams()
      Object.entries(queryParams).forEach(([k, v]) => v != null && v !== '' && q.set(k, v))
      // Always fresh — no cache (backend reads direct from Teable)
      return request(`/api/projects?${q}`, { fresh: true, cacheTtl: 0 })
    },
    get:     (id, opts = {})       => request(`/api/projects/${id}`, { fresh: true, cacheTtl: 0, ...opts }),
    create:  (data)     => request('/api/projects',     { method: 'POST',   body: JSON.stringify(data) }),
    update:  (id, data) => request(`/api/projects/${id}`, { method: 'PATCH',  body: JSON.stringify(data) }),
    delete:  (id)       => request(`/api/projects/${id}`, { method: 'DELETE' }),
    search:  (q, limit = 20) => request(`/api/projects/search?q=${encodeURIComponent(q)}&limit=${limit}`, { fresh: true, cacheTtl: 0 }),
    summary: (opts = {})         => request('/api/projects/summary', { fresh: true, cacheTtl: 0, ...opts }),
    names:   (opts = {})         => request('/api/projects/names', { fresh: true, cacheTtl: 0, ...opts }),
    // Server-side list: one page plus the totals of the filtered scope and the
    // whole portfolio. With the ETag of the copy held, an unchanged answer is a 304.
    query: (params = {}, { etag, signal } = {}) => conditionalGet(`/api/projects/query?${queryString(params)}`, etag, signal),
  },
  ai: {
    chatStream: async (message, history = [], opts = {}) => {
      const token = getAuthToken()
      const authHeader = token ? { Authorization: `Bearer ${token}` } : {}
      if (!_deviceHint) {
        try { _deviceHint = await getDeviceHintHeader() } catch {}
      }
      const _hint = currentDeviceHint() || _deviceHint   // live: gains geo once it arrives
      const hintHeader = _hint ? { 'X-Client-Hint': _hint } : {}
      const res = await fetch(`${BASE_URL}/api/ai/chat/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeader,
          ...hintHeader,
        },
        body: JSON.stringify({
          message,
          history,
          session_id: opts.sessionId || null,
          response_mode: opts.responseMode || 'brief',
          temperature: typeof opts.temperature === 'number' ? opts.temperature : null,
        }),
        signal: opts.signal,
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({ detail: res.statusText }))
        const error = new Error(apiErrorMessage(err, res.status))
        error.status = res.status
        throw error
      }
      return res
    },
    autofill: (description, opts = {}) =>
      request('/api/ai/autofill', {
        method: 'POST',
        body: JSON.stringify({ description }),
        signal: opts.signal,
        timeout: AI_TIMEOUT_MS,
      }),
    analyze:  (record_id, opts = {}) =>
      request('/api/ai/analyze', {
        method: 'POST',
        body: JSON.stringify({ record_id }),
        signal: opts.signal,
        timeout: AI_TIMEOUT_MS,
      }),
    report:   (opts = {}) => {
      const q = new URLSearchParams()
      if (opts.force) q.set('force', 'true')
      if (opts.template) q.set('template', opts.template)
      const qs = q.toString() ? `?${q.toString()}` : ''
      return request(`/api/ai/report${qs}`, { signal: opts.signal, timeout: AI_TIMEOUT_MS })
    },
    statusBriefing: (opts = {}) =>
      request('/api/ai/status-briefing', { signal: opts.signal, timeout: AI_TIMEOUT_MS }),
    reportHistory: (limit = 20) =>
      request(`/api/ai/report/history?limit=${limit}`),
    reportHistoryDetail: (id) =>
      request(`/api/ai/report/history/${encodeURIComponent(id)}`),
    reportHistoryDelete: (id) =>
      request(`/api/ai/report/history/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  },
  invoices: {
    upload: (recordId, fieldName, file) => {
      const form = new FormData()
      form.append('file', file)
      const token = getAuthToken()
      return fetch(`${BASE_URL}/api/invoices/upload/${encodeURIComponent(recordId)}/${encodeURIComponent(fieldName)}`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form,
      }).then(async res => {
        if (!res.ok) {
          const err = await res.json().catch(() => ({ detail: res.statusText }))
          const e = new Error(apiErrorMessage(err, res.status))
          e.status = res.status
          throw e
        }
        const data = await res.json()
        bustInvoiceReads()
        return data
      })
    },
    list:    (params = {}) => {
      const { fresh, cacheTtl, ...queryParams } = params
      const q = new URLSearchParams()
      Object.entries(queryParams).forEach(([k, v]) => v != null && v !== '' && q.set(k, v))
      // Always fresh — no client cache for invoices (backend is also cache-free now)
      return request(`/api/invoices?${q}`, { fresh: true, cacheTtl: 0 })
    },
    // Server-side list: one page plus the totals of the filtered scope and the
    // workspace. With the ETag of the copy held, an unchanged answer is a 304.
    queryPath: (params = {}) => `/api/invoices/query?${queryString(params)}`,
    query: (params = {}, { etag, signal } = {}) => conditionalGet(`/api/invoices/query?${queryString(params)}`, etag, signal),
    // The whole filtered scope as CSV, built on the server.
    exportCsv: (params = {}) => requestBlob(`/api/invoices/export?${queryString(params)}`, { timeout: 120_000 }),
    get:     (id, opts = {})     => request(`/api/invoices/${encodeURIComponent(id)}`, { fresh: true, cacheTtl: 0, ...opts }),
    picklists: (opts = {}) => request('/api/invoices/picklists', { fresh: true, cacheTtl: 0, ...opts }),
    summary: (opts = {})         => request('/api/invoices/summary', opts),
    create:  async (data) => {
      const result = await request('/api/invoices', { method: 'POST', body: JSON.stringify(data) })
      bustInvoiceReads()
      return result
    },
    update:  async (id, data) => {
      const result = await request(`/api/invoices/${id}`, { method: 'PATCH', body: JSON.stringify(data) })
      bustInvoiceReads()
      return result
    },
    delete:  async (id) => {
      const result = await request(`/api/invoices/${id}`, { method: 'DELETE' })
      bustInvoiceReads()
      return result
    },
    agingBuckets: (opts = {}) => request('/api/invoices/aging-buckets', { fresh: true, cacheTtl: 0, ...opts }),
    // One small payload for the Dashboard: slim rows for the activity chart
    // plus the retainer-health aggregate. Replaces a 400-row full-record fetch.
    dashboardActivity: ({ month, limit = 400, ...opts } = {}) => {
      const q = new URLSearchParams({ limit: String(limit) })
      if (month) q.set('month', month)
      return request(`/api/invoices/dashboard-activity?${q}`, { fresh: true, cacheTtl: 0, ...opts })
    },
    sendReminder: (id, body = {}) => request(`/api/invoices/${id}/send-reminder`, { method: 'POST', body: JSON.stringify(body) }),
    // Upload an invoice file (PDF/image) and get AI-extracted fields back.
    // Uses multipart/form-data — do NOT set Content-Type header (browser sets boundary).
    parse: (file) => {
      const form = new FormData()
      form.append('file', file)
      const token = getAuthToken()
      return fetch(`${BASE_URL}/api/invoices/parse`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form,
      }).then(async res => {
        if (!res.ok) {
          const body = await res.json().catch(() => null)
          // Never let a 422 detail array reach Error() — see apiErrorMessage.
          const e = new Error(apiErrorMessage(body, res.status))
          e.status = res.status
          throw e
        }
        const data = await res.json()
        bustWebInvoiceReads()
        return data
      })
    },
  },
  webInvoices: {
    // File upload bypasses the standard request() so the browser sets the
    // multipart/form-data Content-Type with the correct boundary automatically.
    upload: (recordId, fieldName, file) => {
      const form = new FormData()
      form.append('file', file)
      const token = getAuthToken()
      return fetch(`${BASE_URL}/api/web-invoices/upload/${encodeURIComponent(recordId)}/${encodeURIComponent(fieldName)}`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form,
      }).then(async res => {
        if (!res.ok) {
          const err = await res.json().catch(() => ({ detail: res.statusText }))
          const e = new Error(apiErrorMessage(err, res.status))
          e.status = res.status
          throw e
        }
        const data = await res.json()
        bustWebInvoiceReads()
        return data
      })
    },
    list:    (params = {}) => {
      const { fresh, cacheTtl, ...queryParams } = params
      const q = new URLSearchParams()
      Object.entries(queryParams).forEach(([k, v]) => v != null && v !== '' && q.set(k, v))
      return request(`/api/web-invoices?${q}`, { fresh, cacheTtl })
    },
    // Server-side list, as api.invoices.query, with totals per currency.
    query: (params = {}, { etag, signal } = {}) => conditionalGet(`/api/web-invoices/query?${queryString(params)}`, etag, signal),
    exportCsv: (params = {}) => requestBlob(`/api/web-invoices/export?${queryString(params)}`, { timeout: 120_000 }),
    summary:  (opts = {})          => request('/api/web-invoices/summary', opts),
    create:   async (data) => {
      const result = await request('/api/web-invoices', { method: 'POST', body: JSON.stringify(data) })
      bustWebInvoiceReads()
      return result
    },
    update:   async (id, data) => {
      const result = await request(`/api/web-invoices/${id}`, { method: 'PATCH', body: JSON.stringify(data) })
      bustWebInvoiceReads()
      return result
    },
    delete:   async (id) => {
      const result = await request(`/api/web-invoices/${id}`, { method: 'DELETE' })
      bustWebInvoiceReads()
      return result
    },
    clientNames:  ()              => request('/api/web-invoices/client-names'),
    agingBuckets: (opts = {})    => request('/api/web-invoices/aging-buckets', { fresh: true, cacheTtl: 0, ...opts }),
    avatarMap: ()                => request('/api/web-invoices/avatar-map', { cacheTtl: 120_000 }),
    parse: (file) => {
      const form = new FormData()
      form.append('file', file)
      const token = getAuthToken()
      return fetch(`${BASE_URL}/api/web-invoices/parse`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form,
      }).then(async res => {
        if (!res.ok) {
          const err = await res.json().catch(() => ({ detail: res.statusText }))
          const e = new Error(apiErrorMessage(err, res.status))
          e.status = res.status
          throw e
        }
        return res.json()
      })
    },
    picklists: {
      get:    ()                   => request('/api/web-invoices/picklists'),
      add:    async (fieldName, option) => {
        const result = await request(`/api/web-invoices/picklists/${encodeURIComponent(fieldName)}`, {
          method: 'POST', body: JSON.stringify({ option }),
        })
        bustWebInvoiceReads()
        return result
      },
    },
  },
  webProjects: {
    list: (params = {}) => {
      const { fresh, cacheTtl, ...queryParams } = params
      const q = new URLSearchParams()
      Object.entries(queryParams).forEach(([k, v]) => v != null && v !== '' && q.set(k, v))
      return request(`/api/web-projects?${q}`, { fresh, cacheTtl })
    },
    names:   (opts = {})         => request('/api/web-projects/names', { fresh: true, cacheTtl: 0, ...opts }),
    summary: (opts = {})         => request('/api/web-projects/summary', opts),
    get:     (id, opts = {})       => request(`/api/web-projects/${id}`, opts),
    create:  async (data) => {
      const result = await request('/api/web-projects', { method: 'POST', body: JSON.stringify(data) })
      bustWebProjectReads()
      bustWebInvoiceReads()
      return result
    },
    update:  async (id, data) => {
      const result = await request(`/api/web-projects/${id}`, { method: 'PATCH', body: JSON.stringify(data) })
      bustWebProjectReads()
      bustWebInvoiceReads()
      return result
    },
    delete:  async (id) => {
      const result = await request(`/api/web-projects/${id}`, { method: 'DELETE' })
      bustWebProjectReads()
      bustWebInvoiceReads()
      return result
    },
    resources: {
      listAll: (params = {})    => { const q = new URLSearchParams(params).toString(); return request(`/api/web-resources?${q}`) },
      list:    (projectId)      => request(`/api/web-projects/${projectId}/resources?bust=true`),
      get:     (id)             => request(`/api/web-resources/${id}`),
      create:  (data)           => request('/api/web-resources', { method: 'POST',   body: JSON.stringify(data) }),
      update:  (id, data)       => request(`/api/web-resources/${id}`, { method: 'PATCH',  body: JSON.stringify(data) }),
      delete:  (id)             => request(`/api/web-resources/${id}`, { method: 'DELETE' }),
      assign:   (resourceId, projectId) => request(`/api/web-resources/${resourceId}/assign/${projectId}`, { method: 'POST' }),
      unassign: (resourceId, projectId) => request(`/api/web-resources/${resourceId}/assign/${projectId}`, { method: 'DELETE' }),
    },
  },
  status: {
    upload: (recordId, fieldName, file) => {
      const form = new FormData()
      form.append('file', file)
      const token = getAuthToken()
      return fetch(`${BASE_URL}/api/status/upload/${encodeURIComponent(recordId)}/${encodeURIComponent(fieldName)}`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form,
      }).then(async res => {
        if (!res.ok) {
          const err = await res.json().catch(() => ({ detail: res.statusText }))
          const e = new Error(apiErrorMessage(err, res.status))
          e.status = res.status
          throw e
        }
        const data = await res.json()
        clientCacheBust('/api/status')
        return data
      })
    },
    list: (params = {}) => {
      const q = new URLSearchParams()
      Object.entries(params).forEach(([k, v]) => v != null && v !== '' && q.set(k, v))
      return request(`/api/status?${q}`)
    },
    options: (opts = {}) => request('/api/status/options', { fresh: true, cacheTtl: 0, ...opts }),
    create: (data)     => request('/api/status',      { method: 'POST',   body: JSON.stringify(data) }),
    update: (id, data) => request(`/api/status/${id}`, { method: 'PATCH',  body: JSON.stringify(data) }),
    delete: (id)       => request(`/api/status/${id}`, { method: 'DELETE' }),
    picklists: {
      get: () => request('/api/status/picklists'),
      add: (fieldName, option) => request(`/api/status/picklists/${encodeURIComponent(fieldName)}`, {
        method: 'POST',
        body: JSON.stringify({ option }),
      }),
    },
    aiUpdate: (record_ids, extra_context = '') =>
      request('/api/status/ai-update', {
        method: 'POST',
        body: JSON.stringify({ record_ids, extra_context }),
        timeout: AI_TIMEOUT_MS,
      }),
  },
  sharedViews: {
    list: (resourceType = '') => request(resourceType ? `/api/shared-views?resource_type=${encodeURIComponent(resourceType)}` : '/api/shared-views'),
    create: (data)    => request('/api/shared-views', { method: 'POST', body: JSON.stringify(data) }),
    update: (token, data) => request(`/api/shared-views/${token}`, { method: 'PATCH', body: JSON.stringify(data) }),
    delete: (token)   => request(`/api/shared-views/${token}`, { method: 'DELETE' }),
    accesses: (token) => request(`/api/shared-views/${token}/accesses`),
    deleteAccesses: (token, accessIds) => request(`/api/shared-views/${token}/accesses`, {
      method: 'DELETE',
      body: JSON.stringify({ access_ids: accessIds }),
    }),
    // Public — no auth header needed (still uses request() but no token will be found for public users)
    // A password-protected link needs the unlock token from publicUnlock,
    // kept for this tab in sessionStorage (utils/viewUnlock.js).
    publicGet: (token, opts = {}) => {
      const path = opts.fresh
        ? `/api/public/view/${token}?bust=${Date.now()}`
        : `/api/public/view/${token}`
      return request(path, { signal: opts.signal, fresh: !!opts.fresh, headers: viewUnlockHeader(token) }, 1)
    },
    publicUpdate: (token, recordId, data) => request(`/api/public/view/${token}/records/${recordId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
      headers: viewUnlockHeader(token),
    }),
    publicUnlock: (token, password) => request(`/api/public/view/${encodeURIComponent(token)}/unlock`, {
      method: 'POST', body: JSON.stringify({ password }),
    }, 0),
    requestAccess: (token, data) => request(`/api/public/view/${encodeURIComponent(token)}/access-request`, {
      method: 'POST', body: JSON.stringify(data),
    }, 0),
    revealPassword: (token) => request(`/api/shared-views/${token}/password`, { fresh: true }),
    accessRequests: (params = {}) => {
      const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v))
      return request(`/api/shared-views/access-requests${q.toString() ? `?${q}` : ''}`, { fresh: true })
    },
    approveRequest: (id, data = {}) => request(`/api/shared-views/access-requests/${id}/approve`, {
      method: 'POST', body: JSON.stringify(data),
    }),
    denyRequest: (id, data = {}) => request(`/api/shared-views/access-requests/${id}/deny`, {
      method: 'POST', body: JSON.stringify(data),
    }),
    // Fire-and-forget event (record_detail, attachment_open). Uses sendBeacon if available.
    recordEvent: (token, data) => {
      // sendBeacon cannot set headers: a protected link's unlock token rides as ?u=.
      const unlock = getViewUnlock(token)
      const url = `${BASE_URL}/api/public/view/${encodeURIComponent(token)}/event${unlock ? `?u=${encodeURIComponent(unlock)}` : ''}`
      const body = JSON.stringify(data)
      if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
        navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }))
        return
      }
      fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } }).catch(() => {})
    },
  },
  admin: {
    stats:              (opts = {})       => request('/api/admin/stats', opts),
    auditLog:      (p = {})     => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => v != null && v !== '' && q.set(k,v)); return request(`/api/admin/audit-log?${q}`) },
    purgeAuditLog: ({ days, hours } = {}) => { const q = new URLSearchParams(); if (hours != null) q.set('older_than_hours', hours); else if (days != null) q.set('older_than_days', days); return request(`/api/admin/audit-log/purge?${q}`, { method: 'DELETE' }) },
    // sessions: booleans (active_only) are explicitly stringified so false→"false" reaches FastAPI
    sessions:      (p = {})     => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => { if (v != null) q.set(k, String(v)) }); return request(`/api/admin/sessions?${q}`) },
    purgeSessions: ({ days } = {}) => { const q = new URLSearchParams(); if (days != null) q.set('older_than_days', days); return request(`/api/admin/sessions/purge?${q}`, { method: 'DELETE' }) },
    authRoles:     ()           => request('/api/admin/auth/roles'),
    authUsers:     (p = {})     => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => v != null && v !== '' && q.set(k,v)); return request(`/api/admin/auth/users?${q}`, { fresh: true }) },
    createAuthUser: (data = {}) => request('/api/admin/auth/users', { method: 'POST', body: JSON.stringify(data) }),
    approveAuthUser: (id, data = {}) => request(`/api/admin/auth/users/${encodeURIComponent(id)}/approve`, { method: 'PATCH', body: JSON.stringify(data) }),
    rejectAuthUser:  (id, data = {}) => request(`/api/admin/auth/users/${encodeURIComponent(id)}/reject`, { method: 'PATCH', body: JSON.stringify(data) }),
    disableAuthUser: (id, data = {}) => request(`/api/admin/auth/users/${encodeURIComponent(id)}/disable`, { method: 'PATCH', body: JSON.stringify(data) }),
    reactivateAuthUser: (id, data = {}) => request(`/api/admin/auth/users/${encodeURIComponent(id)}/reactivate`, { method: 'PATCH', body: JSON.stringify(data) }),
    updateAuthUserRole: (id, data = {}) => request(`/api/admin/auth/users/${encodeURIComponent(id)}/role`, { method: 'PATCH', body: JSON.stringify(data) }),
    revokeAuthUserSessions: (id) => request(`/api/admin/auth/users/${encodeURIComponent(id)}/sessions/revoke`, { method: 'POST' }),
    updateAuthUserName: (id, data = {}) => request(`/api/admin/auth/users/${encodeURIComponent(id)}/name`, { method: 'PATCH', body: JSON.stringify(data) }),
    setTeableEmail: (id, data = {}) => request(`/api/admin/auth/users/${encodeURIComponent(id)}/teable-email`, { method: 'PATCH', body: JSON.stringify(data) }),
    deleteAuthUser:       (id, force = false) => request(`/api/admin/auth/users/${encodeURIComponent(id)}?force=${force}`, { method: 'DELETE' }),
    userTimeline:         (id, p = {})  => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => v != null && q.set(k,v)); return request(`/api/admin/auth/users/${encodeURIComponent(id)}/timeline?${q}`) },
    // Fetched, not linked: a plain link carries no Authorization header.
    userTimelineExport:   (id, fmt = 'csv') => requestBlob(`/api/admin/auth/users/${encodeURIComponent(id)}/timeline/export?fmt=${encodeURIComponent(fmt)}`),
    resendInvite:         (id)          => request(`/api/admin/auth/users/${encodeURIComponent(id)}/resend-invite`, { method: 'POST' }),
    forcePasswordReset:   (id)          => request(`/api/admin/auth/users/${encodeURIComponent(id)}/force-password-reset`, { method: 'POST' }),
    setUserPassword:      (id, password) => request(`/api/admin/auth/users/${encodeURIComponent(id)}/set-password`, { method: 'POST', body: JSON.stringify({ password }) }),
    impersonate:          (id)           => request(`/api/admin/impersonate/${encodeURIComponent(id)}`, { method: 'POST' }),
    // Pass the impersonation token: the server ends the session the request is authenticated with.
    exitImpersonation:    (token)        => request('/api/admin/impersonate/exit', { method: 'POST', ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) }),
    deploymentHealth:     (opts = {})   => request('/api/admin/deployment-health', opts),
    testSmtp:  (data = {}) => request('/api/admin/auth/email/test', { method: 'POST', body: JSON.stringify(data) }),
    chatSessions:  (p = {})     => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => v != null && v !== '' && q.set(k,v)); return request(`/api/admin/chat-sessions?${q}`) },
    chatMessages:  (id)         => request(`/api/admin/chat-sessions/${id}`),
    aiGenerations: (p = {})     => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => v != null && v !== '' && q.set(k,v)); return request(`/api/admin/ai-generations?${q}`) },
    aiGeneration:  (id)         => request(`/api/admin/ai-generations/${id}`),
    syncLog:       (p = {})     => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => v != null && v !== '' && q.set(k,v)); return request(`/api/admin/sync-log?${q}`) },
    mirrorProjects:(p = {})     => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => v != null && v !== '' && q.set(k,v)); return request(`/api/admin/mirror/projects?${q}`) },
    mirrorInvoices:(p = {})     => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => v != null && v !== '' && q.set(k,v)); return request(`/api/admin/mirror/invoices?${q}`) },
    mirrorWebInvoices:(p = {})  => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => v != null && v !== '' && q.set(k,v)); return request(`/api/admin/mirror/web-invoices?${q}`) },
    recordHistory: (p = {})     => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => v != null && v !== '' && q.set(k,v)); return request(`/api/admin/record-history?${q}`) },
    sharedLinks:   (p = {})     => { const q = new URLSearchParams(); Object.entries(p).forEach(([k,v]) => v != null && v !== '' && q.set(k,v)); return request(`/api/admin/shared-links?${q}`) },
    sharedLinkAccesses: (token, limit = 200) => request(`/api/admin/shared-links/${token}/accesses?limit=${limit}`),
    sharedLinkStats: (token) => request(`/api/admin/shared-links/${token}/stats`),
    watchdog:      ()           => request('/api/admin/watchdog',      { method: 'POST' }),
    clearCache:    ()           => request('/api/admin/cache/clear', { method: 'POST' }).then(r => { clientCacheBust(''); return r }),
    backupStatus:  ()           => request('/api/admin/backup/status', { fresh: true }, 0),
    backupRun:     ()           => request('/api/admin/backup/run', { method: 'POST' }),
    signOutEveryone: (confirm)  => request('/api/admin/security/sign-out-everyone', { method: 'POST', body: JSON.stringify({ confirm }) }),
    triggerSync:   (opts = {})  => request(`/api/admin/sync/trigger${opts.applyDeletions ? '?apply_deletions=true' : ''}`, { method: 'POST' }),
    triggerAgingRefresh:    ()   => request('/api/admin/sync/aging-refresh',    { method: 'POST' }),
    triggerDurationRefresh: ()   => request('/api/admin/sync/duration-refresh', { method: 'POST' }),
    diagnoseSync:  ()           => request('/api/admin/sync/diagnose'),
    getLogs:  (logType, limit = 300) => request(`/api/admin/logs/${encodeURIComponent(logType)}?limit=${limit}`),
    insightConfigs: (p = {}) => { const q = new URLSearchParams(); Object.entries(p).forEach(([k, v]) => v != null && v !== '' && q.set(k, v)); return request(`/api/admin/insight-configs?${q}`) },
    insightExports: (p = {}) => { const q = new URLSearchParams(); Object.entries(p).forEach(([k, v]) => v != null && v !== '' && q.set(k, v)); return request(`/api/admin/insight-exports?${q}`) },
    permissionMatrix: () => request('/api/admin/permissions/matrix'),
    setUserPermission: (userId, permKey, granted) => request(
      `/api/admin/permissions/users/${encodeURIComponent(userId)}/${encodeURIComponent(permKey)}`,
      { method: 'PUT', body: JSON.stringify({ granted }) }
    ),
    // API keys travel only in a JSON body; responses carry just the last four characters.
    aiGateway: {
      get:           ()             => request('/api/admin/ai-gateway'),
      saveProvider:  (key, data)    => request(`/api/admin/ai-gateway/providers/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(data) }),
      setKey:        (key, apiKey)  => request(`/api/admin/ai-gateway/providers/${encodeURIComponent(key)}/key`, { method: 'PUT', body: JSON.stringify({ api_key: apiKey }) }),
      removeKey:     (key)          => request(`/api/admin/ai-gateway/providers/${encodeURIComponent(key)}/key`, { method: 'DELETE' }),
      testProvider:  (key)          => request(`/api/admin/ai-gateway/providers/${encodeURIComponent(key)}/test`, { method: 'POST', timeout: AI_TIMEOUT_MS }),
      testAll:       ()             => request('/api/admin/ai-gateway/providers/test-all', { method: 'POST', timeout: AI_TIMEOUT_MS }),
      saveTask:      (key, data)    => request(`/api/admin/ai-gateway/tasks/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(data) }),
      prompt:        (key)          => request(`/api/admin/ai-gateway/tasks/${encodeURIComponent(key)}/prompt`),
      promptVersion: (key, v)       => request(`/api/admin/ai-gateway/tasks/${encodeURIComponent(key)}/prompt/versions/${encodeURIComponent(v)}`),
      savePrompt:    (key, prompt)  => request(`/api/admin/ai-gateway/tasks/${encodeURIComponent(key)}/prompt`, { method: 'PUT', body: JSON.stringify({ prompt }) }),
      testTask:      (key, input)   => request(`/api/admin/ai-gateway/tasks/${encodeURIComponent(key)}/test`, { method: 'POST', body: JSON.stringify({ input }), timeout: AI_TIMEOUT_MS }),
      saveGlobal:    (data)         => request('/api/admin/ai-gateway/global', { method: 'PATCH', body: JSON.stringify(data) }),
      addProvider:   (data)         => request('/api/admin/ai-gateway/providers', { method: 'POST', body: JSON.stringify(data) }),
      deleteProvider:(key)          => request(`/api/admin/ai-gateway/providers/${encodeURIComponent(key)}`, { method: 'DELETE' }),
      fetchModels:   (key)          => request(`/api/admin/ai-gateway/providers/${encodeURIComponent(key)}/models/fetch`, { method: 'POST', timeout: AI_TIMEOUT_MS }),
      saveModel:     (data)         => request('/api/admin/ai-gateway/models', { method: 'PUT', body: JSON.stringify(data) }),
      importModels:  (provider, models) => request('/api/admin/ai-gateway/models/import', { method: 'POST', body: JSON.stringify({ provider, models }) }),
      deleteModel:   (provider, model) => request(`/api/admin/ai-gateway/models?${new URLSearchParams({ provider, model })}`, { method: 'DELETE' }),
      modelStats:    (days = 7)     => request(`/api/admin/ai-gateway/models/stats?days=${encodeURIComponent(days)}`),
      saveDefaultRoute: (route)     => request('/api/admin/ai-gateway/routing/default', { method: 'PUT', body: JSON.stringify({ route }) }),
      saveBreaker:   (data)         => request('/api/admin/ai-gateway/breaker', { method: 'PATCH', body: JSON.stringify(data) }),
      resetBench:    (target = null) => request('/api/admin/ai-gateway/breaker/reset', { method: 'POST', body: JSON.stringify({ target }) }),
      saveLimits:    (scope, target, limits) => request('/api/admin/ai-gateway/limits', { method: 'PUT', body: JSON.stringify({ scope, target, limits }) }),
      calls:         (p = {})       => { const q = new URLSearchParams(); Object.entries(p).forEach(([k, v]) => v != null && v !== '' && q.set(k, v)); return request(`/api/admin/ai-gateway/calls?${q}`) },
      call:          (id)           => request(`/api/admin/ai-gateway/calls/${encodeURIComponent(id)}`),
    },
  },
  insights: {
    revenueSheet: () => request('/api/insights/revenue-sheet', { fresh: true }),
    // The phone screens' insight cards and summary series for one scope.
    cards: (scope, tz = -new Date().getTimezoneOffset(), opts = {}) =>
      request(`/api/insights?scope=${encodeURIComponent(scope)}&tz=${encodeURIComponent(tz)}`, opts),
    listConfigs: (p = {}) => { const q = new URLSearchParams(); Object.entries(p).forEach(([k, v]) => v != null && v !== '' && q.set(k, v)); return request(`/api/insights/configs?${q}`) },
    createConfig: (data) => request('/api/insights/configs', { method: 'POST', body: JSON.stringify(data) }),
    updateConfig: (id, data) => request(`/api/insights/configs/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
    deleteConfig: (id) => request(`/api/insights/configs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    export: (data, opts = {}) => requestBlob('/api/insights/export', { method: 'POST', body: JSON.stringify(data), signal: opts.signal, timeout: AI_TIMEOUT_MS }),
  },
  apiKeys: {
    list:   ()           => request('/api/auth/api-keys', { fresh: true }, 0),
    create: (name, days) => request('/api/auth/api-keys', { method: 'POST', body: JSON.stringify({ name, days }) }),
    revoke: (id)         => request(`/api/auth/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  },
  auth: {
    // Password is sent once over HTTPS, never stored client-side.
    // Only the returned token persists in localStorage.
    login:  (password) => request('/api/auth/login',  { method: 'POST', body: JSON.stringify({ password }) }),
    emailLogin: (email, password) => request('/api/auth/email/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
    emailRegister: (data) => request('/api/auth/email/register', { method: 'POST', body: JSON.stringify(data) }),
    providers: () => request('/api/auth/providers', {}, 0),
    googleStartUrl: (next = '/') => `${API_BASE_URL}/api/auth/google/start?next=${encodeURIComponent(next || '/')}`,
    zohoStartUrl:   (next = '/') => `${API_BASE_URL}/api/auth/zoho/start?next=${encodeURIComponent(next || '/')}`,
    forgotPassword: (email) => request('/api/auth/email/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
    resetPassword: (token, password) => request('/api/auth/email/reset-password', { method: 'POST', body: JSON.stringify({ token, password }) }),
    verify: ()         => request('/api/auth/verify', {}, 0),
    // An explicit token ends that session (e.g. a superadmin's own while impersonating).
    logout: (token)    => request('/api/auth/logout', { method: 'POST', ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) }, 0),
    getProfile:      ()       => request('/api/auth/profile'),
    updateProfile:   (data)   => request('/api/auth/profile', { method: 'PATCH', body: JSON.stringify(data) }),
    changePassword:  (data)   => request('/api/auth/change-password', { method: 'POST', body: JSON.stringify(data) }),
    uploadAvatar: (file) => {
      const form = new FormData()
      form.append('file', file)
      return request('/api/auth/profile/avatar', { method: 'POST', body: form, headers: null })
    },
    deleteAvatar: () => request('/api/auth/profile/avatar', { method: 'DELETE' }),
  },
  studio: {
    documents:     ()          => request('/api/studio/documents'),
    deleteDocument:(id)        => request(`/api/studio/documents/${id}`, { method: 'DELETE' }),
    // XMLHttpRequest rather than fetch: fetch reports download progress but not
    // upload progress, and a 15 MB PDF over a phone connection is exactly when
    // a progress bar stops the user wondering whether anything is happening.
    upload:        (fileObj, onProgress) => new Promise((resolve, reject) => {
      const fd = new FormData(); fd.append('file', fileObj)
      const xhr = new XMLHttpRequest()
      xhr.open('POST', `${BASE_URL}/api/studio/documents`)
      const token = getAuthToken()
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
      const _xh = currentDeviceHint() || _deviceHint
      if (_xh) xhr.setRequestHeader('X-Client-Hint', _xh)
      xhr.timeout = 180000
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100))
      }
      xhr.onload = () => {
        let body = {}
        try { body = JSON.parse(xhr.responseText || '{}') } catch { /* handled below */ }
        if (xhr.status >= 200 && xhr.status < 300) return resolve(body)
        const msg = apiErrorMessage(body, xhr.status)
        reject(new Error(msg === `HTTP ${xhr.status}` ? `Upload failed (${xhr.status})` : msg))
      }
      xhr.onerror   = () => reject(new Error('Upload failed — check your connection.'))
      xhr.ontimeout = () => reject(new Error('Upload timed out. Try a smaller file.'))
      xhr.send(fd)
    }),
    // A question runs two model calls (answer + verification), so it gets the
    // AI budget rather than the default request timeout, and no retries — a
    // slow answer is not a failed one.
    ask:           (data)      => request('/api/studio/ask', {
      method: 'POST', body: JSON.stringify(data), timeout: 120000,
    }, 0),
    datasets:      ()          => request('/api/studio/datasets'),
    // Which retrieval is actually running on this deployment — the UI states it
    // rather than implying semantic search that may not be installed.
    health:        ()          => request('/api/studio/health'),
    // Two model calls (question → spec, then numbers → prose), so it takes the
    // AI budget and no retries: a slow answer is not a failed one.
    analyze:       (data)      => request('/api/studio/analyze', {
      method: 'POST', body: JSON.stringify(data), timeout: 120000,
    }, 0),
    threads:       ()          => request('/api/studio/threads'),
    thread:        (id)        => request(`/api/studio/threads/${id}`),
    deleteThread:  (id)        => request(`/api/studio/threads/${id}`, { method: 'DELETE' }),
    usage:         ()          => request('/api/studio/usage'),
  },

  // Nested pages: the sidebar tree, trash and favourites (routers/page_tree.py).
  // Every write drops the cached page reads, so the next open is fresh.
  pageTree: {
    tree:          ()          => request('/api/pages/tree', { fresh: true }),
    // Reload only when it changed: a 304 answers { notModified: true }.
    treeIfChanged: (etag)      => conditionalGet('/api/pages/tree', etag),
    recent:        ()          => request('/api/pages/recent', { fresh: true }),
    trash:         ()          => request('/api/pages/trash', { fresh: true }),
    favourites:    ()          => request('/api/pages/favourites', { fresh: true }),
    breadcrumbs:   (id)        => request(`/api/pages/${id}/breadcrumbs`, { fresh: true }),
    children:      (id)        => request(`/api/pages/${id}/children`, { fresh: true }),
    move:          (id, data)  => pageWrite(request(`/api/pages/${id}/move`, { method: 'POST', body: JSON.stringify(data) })),
    createChild:   (id, data)  => pageWrite(request(`/api/pages/${id}/children`, { method: 'POST', body: JSON.stringify(data) })),
    appearance:    (id, data)  => pageWrite(request(`/api/pages/${id}/appearance`, { method: 'PUT', body: JSON.stringify(data) })),
    trashPage:     (id)        => pageWrite(request(`/api/pages/${id}/trash`, { method: 'POST' })),
    restore:       (id)        => pageWrite(request(`/api/pages/${id}/restore`, { method: 'POST' })),
    deleteForever: (id)        => pageWrite(request(`/api/pages/${id}/forever`, { method: 'DELETE' })),
    favourite:     (id, on)    => pageWrite(request(`/api/pages/${id}/favourite`, { method: on ? 'PUT' : 'DELETE' })),
  },

  // Databases: typed rows over the page tree (routers/databases.py).
  databases: {
    fromWorkspaceProjects: () => pageWrite(request('/api/databases/from-workspace/projects', { method: 'POST' })),
    templates:     ()          => request('/api/databases/templates'),
    people:        ()          => request('/api/databases/people'),
    create:        (data)      => request('/api/databases', { method: 'POST', body: JSON.stringify(data) }),
    fromCsv:       (data)      => pageWrite(request('/api/databases/from-csv', { method: 'POST', body: JSON.stringify(data) })),
    fromXlsx:      (data)      => pageWrite(request('/api/databases/from-xlsx', { method: 'POST', body: JSON.stringify(data) })),
    sync:          (id, data)  => request(`/api/databases/${id}/sync`, { method: 'POST', body: JSON.stringify(data), timeout: 90000 }, 0),
    get:           (id)        => request(`/api/databases/${id}`, { fresh: true }),
    // The database and the first rows of a view in one request.
    open:          (id, { viewId, limit = 100 } = {}) => request(`/api/databases/${id}?rows=1&limit=${limit}${viewId ? `&view_id=${encodeURIComponent(viewId)}` : ''}`, { fresh: true }),
    rowContext:    (pageId)    => request(`/api/databases/row-context/${pageId}`, { fresh: true }),
    // data.revision: the revision the change was made against (409 when stale);
    // data.deleted: property ids to remove (others missing from data are kept).
    saveSchema:    (id, data)  => request(`/api/databases/${id}/schema`, { method: 'PUT', body: JSON.stringify(data) }),
    // One view (filter, sort, columns, name…) without touching the rest of the schema.
    saveView:      (id, viewId, data) => request(`/api/databases/${id}/views/${encodeURIComponent(viewId)}`, { method: 'PUT', body: JSON.stringify(data) }),
    deleteView:    (id, viewId) => request(`/api/databases/${id}/views/${encodeURIComponent(viewId)}`, { method: 'DELETE' }),
    query:         (id, data)  => request(`/api/databases/${id}/query`, { method: 'POST', body: JSON.stringify(data || {}) }),
    createRow:     (id, data)  => request(`/api/databases/${id}/rows`, { method: 'POST', body: JSON.stringify(data || {}) }),
    updateRow:     (id, rowId, data) => request(`/api/databases/${id}/rows/${rowId}`, { method: 'PATCH', body: JSON.stringify(data) }),
    bulkUpdate:    (id, updates) => request(`/api/databases/${id}/rows/bulk`, { method: 'POST', body: JSON.stringify({ updates }) }),
    deleteRows:    (id, ids)   => request(`/api/databases/${id}/rows/delete`, { method: 'POST', body: JSON.stringify({ ids }) }),
    publishRows:   (id, published) => request(`/api/databases/${id}/rows/publish`, { method: 'POST', body: JSON.stringify({ published }) }),
    exportCsv:     (id)        => requestBlob(`/api/databases/${id}/export.csv`),
    // data.import_id: one id per import, reused on retry (the server answers
    // a repeat with duplicate: true instead of adding the rows again).
    importCsv:     (id, data)  => request(`/api/databases/${id}/import`, { method: 'POST', body: JSON.stringify(data), timeout: 60000 }, 0),
  },

  pages: {
    // The slim list (no database rows, list metadata only).
    list:          (opts={})    => request('/api/pages/', opts),
    // The same list, reloaded only when it changed: { notModified } or { data, etag }.
    listIfChanged: (etag)      => conditionalGet('/api/pages/', etag),
    // client_request_id makes a retried create return the page the first
    // attempt made. Retries are the caller's (see components/pages/pageSaver).
    create:        (data)      => pageWrite(request('/api/pages/', { method: 'POST', body: JSON.stringify(data) })),
    // Always from the server: a cached copy reopened and then autosaved would
    // write stale content back.
    get:           (id)        => request(`/api/pages/${id}`, { fresh: true, timeout: 45_000 }),
    // Everything the editor shows around a page in one request:
    // { page, breadcrumbs, children, children_has_more, row_context, open_thread_count }.
    context:       (id, childrenLimit = 50) => request(`/api/pages/${id}/context?children_limit=${childrenLimit}`, { fresh: true, timeout: 45_000 }),
    // base_updated_at in data makes a stale save a 409 instead of an overwrite.
    // opts.keepalive lets a save outlive the tab (sent while the page unloads).
    update:        (id, data, opts = {}) => {
      const body = JSON.stringify(data)
      return pageWrite(request(`/api/pages/${id}`, {
        method: 'PUT', body,
        ...(opts.keepalive && body.length < 60_000 ? { keepalive: true } : {}),
        // A large document takes longer than the default to upload.
        ...(body.length > 1_000_000 ? { timeout: 60_000 } : {}),
      }))
    },
    // Moves the page and its sub-pages to the trash (restorable).
    delete:        (id)        => pageWrite(request(`/api/pages/${id}`, { method: 'DELETE' })),
    publish:       (id, published) => pageWrite(request(`/api/pages/${id}/publish`, { method: 'POST', body: JSON.stringify({ published }) })),
    analytics:     (id, params) => request(`/api/pages/${id}/analytics?${new URLSearchParams(params || {})}`),
    insights:      (id)         => request(`/api/pages/${id}/insights`),
    visitors:      (id, params) => request(`/api/pages/${id}/visitors?${new URLSearchParams(params || {})}`, { fresh: true, cacheTtl: 0 }),
    deleteView:    (pageId, viewId) => request(`/api/pages/${pageId}/views/${viewId}`, { method: 'DELETE' }),
    // A 410 means the page's link has expired; flagged so the viewer can say
    // so instead of showing "not found".
    publicGet:     (slug)      => fetch(`${BASE_URL}/api/public/pages/${slug}`).then(async r => {
      const data = await r.json().catch(() => ({}))
      return r.status === 410 ? { ...(data || {}), expired: true } : data
    }),
    publicVerify:  (slug, password) => fetch(`${BASE_URL}/api/public/pages/${slug}/verify`, { method: 'POST', body: JSON.stringify({ password }), headers: { 'Content-Type': 'application/json' } }).then(async r => {
      const data = await r.json().catch(() => ({}))
      return r.status === 410 ? { ...(data || {}), expired: true } : data
    }),
    // Notes visitors leave on cells of a shared database, and the owner's side.
    publicNotes:   (slug)       => request(`/api/public/pages/${encodeURIComponent(slug)}/notes`, { fresh: true, cacheTtl: 0 }, 0),
    publicAddNote: (slug, data) => request(`/api/public/pages/${encodeURIComponent(slug)}/notes`, { method: 'POST', body: JSON.stringify(data) }, 0),
    visitorNotes:  (id)         => request(`/api/pages/${id}/visitor-notes`, { fresh: true, cacheTtl: 0 }),
    resolveVisitorNote: (id, noteId, reopen = false) => request(`/api/pages/${id}/visitor-notes/${noteId}/${reopen ? 'reopen' : 'resolve'}`, { method: 'POST' }),
    deleteVisitorNote:  (id, noteId) => request(`/api/pages/${id}/visitor-notes/${noteId}`, { method: 'DELETE' }),
    visitorNoteSettings: (id, enabled) => request(`/api/pages/${id}/visitor-notes/settings`, { method: 'PUT', body: JSON.stringify({ enabled }) }),
    // "Request the password" for a protected page, and the owner's side of it.
    publicRequestAccess: (slug, data) => request(`/api/public/pages/${encodeURIComponent(slug)}/access-request`, {
      method: 'POST', body: JSON.stringify(data),
    }, 0),
    access:        (id)        => request(`/api/pages/${id}/access`, { fresh: true }),
    updateAccess:  (id, data)  => request(`/api/pages/${id}/access`, { method: 'PUT', body: JSON.stringify(data) }),
    revealPassword: (id)       => request(`/api/pages/${id}/password`, { fresh: true }),
    accessRequests: (id, params = {}) => {
      const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v))
      return request(`/api/pages/${id}/access-requests${q.toString() ? `?${q}` : ''}`, { fresh: true })
    },
    approveRequest: (id, requestId, data = {}) => request(`/api/pages/${id}/access-requests/${requestId}/approve`, {
      method: 'POST', body: JSON.stringify(data),
    }),
    denyRequest:   (id, requestId, data = {}) => request(`/api/pages/${id}/access-requests/${requestId}/deny`, {
      method: 'POST', body: JSON.stringify(data),
    }),
    publicLogView: (slug, data) => fetch(`${BASE_URL}/api/public/pages/${slug}/view`, { method: 'POST', body: JSON.stringify(data || {}), headers: { 'Content-Type': 'application/json' } }),
    // Parks unsaved editor content so the public renderer can serve it. The
    // preview and the published page then come out of the same pipeline.
    preview:       (content)   => request('/api/pages/preview', { method: 'POST', body: JSON.stringify({ content }) }),
    // Short-lived token that frames an artifact by id (for embedding), even before it is published.
    artifactToken: (id)        => request(`/api/pages/${id}/artifact-token`, { method: 'POST' }),
    uploadAsset:   (fileObj)    => { const fd = new FormData(); fd.append('file', fileObj); return request('/api/pages/upload', { method: 'POST', body: fd, headers: null }) },
    deleteAsset:   (path)       => request(`/api/pages/asset?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),
    slugCheck:     (slug, excludeId) => request(`/api/pages/slug-check?slug=${encodeURIComponent(slug)}${excludeId ? `&exclude_id=${encodeURIComponent(excludeId)}` : ''}`),
    versions:      (id)            => request(`/api/pages/${id}/versions`, { fresh: true }),
    getVersion:    (id, verId)     => request(`/api/pages/${id}/versions/${verId}`),
    restoreVersion:(id, verId)     => pageWrite(request(`/api/pages/${id}/versions/${verId}/restore`, { method: 'POST' })),
    // Generation runs long enough that the default timeout would fire before
    // the model finishes, so it gets its own budget. retries=0 deliberately:
    // a slow generation is not a failed one, and retrying would run the model
    // two more times for the same request.
    aiGenerate:    (data)          => request('/api/pages/ai-generate', {
      method: 'POST', body: JSON.stringify(data), timeout: 120000,
    }, 0),
    // ── Agentic Studio endpoints ──────────────────────────────────────
    // SSE streaming page generation — returns the raw Response for the caller
    // to consume via ReadableStream, matching the chatStream pattern.
    aiStream: async (data, opts = {}) => {
      const token = getAuthToken()
      const authHeader = token ? { Authorization: `Bearer ${token}` } : {}
      if (!_deviceHint) {
        try { _deviceHint = await getDeviceHintHeader() } catch {}
      }
      const _hint = currentDeviceHint() || _deviceHint   // live: gains geo once it arrives
      const hintHeader = _hint ? { 'X-Client-Hint': _hint } : {}
      const res = await fetch(`${BASE_URL}/api/pages/ai/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeader,
          ...hintHeader,
        },
        body: JSON.stringify(data),
        signal: opts.signal,
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({ detail: res.statusText }))
        const error = new Error(apiErrorMessage(err, res.status))
        error.status = res.status
        throw error
      }
      return res
    },
    // The plan before an artifact is built. The server answers within ~15 s or
    // says { fallback: true }; the client gives up a little later regardless
    // and builds straight away, so the plan never holds a build up for long.
    aiPlan:        (data)          => request('/api/pages/ai/plan', {
      method: 'POST', body: JSON.stringify(data), timeout: 20000,
    }, 0),
    aiInterview:   (data)          => request('/api/pages/ai/interview', {
      method: 'POST', body: JSON.stringify(data), timeout: AI_TIMEOUT_MS,
    }),
    aiSectionEdit: (data)          => request('/api/pages/ai/section-edit', {
      method: 'POST', body: JSON.stringify(data), timeout: 120000,
    }, 0),
    aiFixError:    (data)          => request('/api/pages/ai/fix-error', {
      method: 'POST', body: JSON.stringify(data), timeout: 120000,
    }, 0),
  },

  // What the block editor needs to link pages: the outline to pick from, and
  // a new sub-page (client_request_id makes a retried create return the same page).
  pageLinks: {
    tree:        ()             => request('/api/pages/tree', { cacheTtl: 30_000 }),
    createChild: (parentId, data) => request(`/api/pages/${parentId}/children`, { method: 'POST', body: JSON.stringify(data) }),
  },

  // Page comments, @mentions and notifications (routers/comments.py).
  comments: {
    list:     (pageId, status = 'all') => request(`/api/pages/${pageId}/comments?status=${status}`, { fresh: true }),
    create:   (pageId, data)           => request(`/api/pages/${pageId}/comments`, { method: 'POST', body: JSON.stringify(data) }),
    reply:    (pageId, threadId, data) => request(`/api/pages/${pageId}/comments/${threadId}/replies`, { method: 'POST', body: JSON.stringify(data) }),
    edit:     (pageId, commentId, body) => request(`/api/pages/${pageId}/comments/${commentId}`, { method: 'PATCH', body: JSON.stringify({ body }) }),
    remove:   (pageId, commentId)      => request(`/api/pages/${pageId}/comments/${commentId}`, { method: 'DELETE' }),
    resolve:  (pageId, threadId)       => request(`/api/pages/${pageId}/comments/${threadId}/resolve`, { method: 'POST' }),
    reopen:   (pageId, threadId)       => request(`/api/pages/${pageId}/comments/${threadId}/reopen`, { method: 'POST' }),
    mentions: (pageId, q = '')         => request(`/api/pages/${pageId}/mentions?q=${encodeURIComponent(q)}`, { fresh: true }),
  },
  notifications: {
    list:        (opts = {}) => request(`/api/notifications?unread=${opts.unread ? 'true' : 'false'}&limit=${opts.limit || 30}`, { fresh: true }),
    unreadCount: ()          => request('/api/notifications/unread-count', { fresh: true }, 0),
    markRead:    (id)        => request(`/api/notifications/${id}/read`, { method: 'POST' }),
    markAllRead: (pageId)    => request('/api/notifications/read-all', { method: 'POST', body: JSON.stringify(pageId ? { page_id: pageId } : {}) }),
    remove:      (id)        => request(`/api/notifications/${id}`, { method: 'DELETE' }),
    clearAll:    ()          => request('/api/notifications', { method: 'DELETE' }),
  },
}
