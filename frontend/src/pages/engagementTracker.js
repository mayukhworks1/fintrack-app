// Quietly measures how a shared page is read and reports it back, so the
// owner can see time on page, how far it was read, and copy or print
// attempts. Nothing is shown to the reader. The owner is tracking engagement
// on their own published page, the way DocSend or Google Analytics do.
//
// It sends a short heartbeat every ~15s and a final beacon as the page is
// closed or hidden, each tagged with the same random session key so the
// server updates one view row. Active time counts only while the tab is
// visible and the reader has interacted recently (no counting an idle tab).

import { API_BASE_URL } from '../services/api'

// A random id kept in this browser between visits, so repeat visits by the
// same person group into one visitor. No account, no personal data.
export function visitorId() {
  try {
    let v = localStorage.getItem('fp_vid')
    if (!v) { v = (crypto?.randomUUID ? crypto.randomUUID().replace(/-/g, '') : `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`).slice(0, 32); localStorage.setItem('fp_vid', v) }
    return v
  } catch { return null }
}

export function makeSessionKey() {
  try {
    if (crypto?.randomUUID) return crypto.randomUUID().replace(/-/g, '').slice(0, 32)
  } catch { /* no crypto */ }
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

export function startEngagement(slug, sessionKey) {
  if (typeof window === 'undefined' || !slug || !sessionKey) return () => {}
  // Never touch the network under the test runner.
  try { if (import.meta.env?.VITEST || import.meta.env?.MODE === 'test') return () => {} } catch { /* no import.meta */ }
  const start = Date.now()
  let activeMs = 0
  let lastTick = Date.now()
  let lastInteract = Date.now()
  let maxScroll = 0
  let reachedEnd = false
  let copyCount = 0
  let copyChars = 0
  const copySamples = []
  let printCount = 0
  let hiddenCount = 0
  let stopped = false
  // Per-section read time: which heading is in view, and for how long.
  const sectionMs = {}
  let curSection = null
  let headings = []
  const refreshHeadings = () => {
    headings = Array.from(document.querySelectorAll('.ft-prose [id], .md [id]'))
      .filter(el => /^H[1-3]$/.test(el.tagName) && el.id)
  }
  const sectionInView = () => {
    // The last heading whose top is above the middle of the viewport is the
    // one being read.
    const mid = window.innerHeight * 0.4
    let found = null
    for (const h of headings) { if (h.getBoundingClientRect().top <= mid) found = h.id; else break }
    return found
  }
  const IDLE_AFTER = 30000   // after 30s without a move/scroll/key, stop counting active time

  const scrollPct = () => {
    const doc = document.documentElement
    const max = (doc.scrollHeight || 0) - window.innerHeight
    if (max <= 0) return 100
    return Math.max(0, Math.min(100, Math.round((window.scrollY / max) * 100)))
  }

  const tick = () => {
    const now = Date.now()
    const gap = now - lastTick
    lastTick = now
    // Count the gap as active only while the tab is visible and the reader
    // was active within the idle window, and never a jump bigger than a tick.
    if (document.visibilityState === 'visible' && now - lastInteract < IDLE_AFTER && gap < 4000) {
      activeMs += gap
      if (!headings.length) refreshHeadings()
      const sec = sectionInView()
      if (sec) { sectionMs[sec] = (sectionMs[sec] || 0) + gap; curSection = sec }
    }
  }
  const interacted = () => { lastInteract = Date.now() }
  const onScroll = () => {
    interacted()
    const p = scrollPct()
    if (p > maxScroll) maxScroll = p
    if (p >= 97) reachedEnd = true
  }
  const onCopy = () => {
    copyCount += 1
    try {
      const sel = String(window.getSelection?.() || '').trim()
      if (sel) { copyChars += sel.length; if (copySamples.length < 10) copySamples.push(sel.slice(0, 280)) }
    } catch { /* selection not readable */ }
    queueSend(false)
  }
  const onContextMenu = () => { interacted() }
  const onPrint = () => { printCount += 1; queueSend(false) }
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') { hiddenCount += 1; queueSend(true) }
    else { lastTick = Date.now(); interacted() }
  }

  const roundedSections = () => {
    const out = {}
    for (const k in sectionMs) if (sectionMs[k] >= 500) out[k] = Math.round(sectionMs[k])
    return out
  }
  const snapshot = () => ({
    session_key: sessionKey,
    sections: Object.keys(sectionMs).length ? roundedSections() : undefined,
    active_ms: Math.round(activeMs),
    total_ms: Date.now() - start,
    max_scroll: maxScroll,
    reached_end: reachedEnd,
    copy_count: copyCount,
    copy_chars: copyChars,
    copy_samples: copySamples.length ? copySamples : undefined,
    print_count: printCount,
    hidden_count: hiddenCount,
  })

  const url = `${API_BASE_URL}/api/public/pages/${encodeURIComponent(slug)}/engagement`
  const send = (useBeacon) => {
    tick()
    const body = JSON.stringify(snapshot())
    try {
      if (useBeacon && navigator.sendBeacon) {
        navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }))
        return
      }
    } catch { /* fall through to fetch */ }
    try { fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, keepalive: true }).catch(() => {}) } catch { /* ignore */ }
  }
  // Coalesce bursts (e.g. several quick copies) into one send.
  let pending = null
  const queueSend = (beacon) => {
    if (stopped) return
    if (beacon) { send(true); return }
    if (pending) return
    pending = setTimeout(() => { pending = null; send(false) }, 1200)
  }

  const sampler = setInterval(tick, 3000)
  const timer = setInterval(() => { tick(); send(false) }, 15000)
  window.addEventListener('scroll', onScroll, { passive: true })
  for (const ev of ['mousemove', 'keydown', 'pointerdown', 'touchstart', 'wheel']) window.addEventListener(ev, interacted, { passive: true })
  document.addEventListener('copy', onCopy, true)
  document.addEventListener('cut', onCopy, true)
  document.addEventListener('contextmenu', onContextMenu, true)
  window.addEventListener('beforeprint', onPrint)
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pagehide', () => send(true))

  // One early report so a very short visit still registers time and scroll.
  const early = setTimeout(() => send(false), 4000)

  return () => {
    if (stopped) return
    stopped = true
    clearInterval(timer); clearInterval(sampler); clearTimeout(early); if (pending) clearTimeout(pending)
    window.removeEventListener('scroll', onScroll)
    for (const ev of ['mousemove', 'keydown', 'pointerdown', 'touchstart', 'wheel']) window.removeEventListener(ev, interacted)
    document.removeEventListener('copy', onCopy, true)
    document.removeEventListener('cut', onCopy, true)
    document.removeEventListener('contextmenu', onContextMenu, true)
    window.removeEventListener('beforeprint', onPrint)
    document.removeEventListener('visibilitychange', onVisibility)
    send(true)
  }
}
