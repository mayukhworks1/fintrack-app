// A presentation shown the way a deck should be: one slide at a time, edge to
// edge at its own shape, with arrows, a counter, thumbnails and a full-screen
// mode. Slides are PDF pages drawn with pdf.js (a PowerPoint arrives already
// converted to PDF by the server). A portrait PDF is a document, not a deck,
// so it is handed to the scrolling viewer instead.
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, Maximize2, X, Download } from 'lucide-react'
import PdfViewer, { fetchPdfBytes } from './PdfViewer'

async function renderPage(doc, n, width) {
  const page = await doc.getPage(n)
  const base = page.getViewport({ scale: 1 })
  const vp = page.getViewport({ scale: width / base.width })
  const canvas = document.createElement('canvas')
  canvas.width = Math.floor(vp.width)
  canvas.height = Math.floor(vp.height)
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise
  const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.92))
  return blob ? URL.createObjectURL(blob) : canvas.toDataURL('image/jpeg', 0.92)
}

const btn = {
  width: 40, height: 40, borderRadius: 999, border: '1px solid rgba(255,255,255,.22)',
  background: 'rgba(20,20,28,.55)', color: '#fff', display: 'grid', placeItems: 'center',
  backdropFilter: 'blur(14px) saturate(160%)', WebkitBackdropFilter: 'blur(14px) saturate(160%)',
  cursor: 'pointer', boxShadow: '0 4px 18px rgba(0,0,0,.25)', transition: 'opacity .2s, transform .15s',
}

export default function SlideDeck({ url, downloadHref, onFail, title = 'Presentation' }) {
  const [state, setState] = useState({ status: 'loading' })
  const [slides, setSlides] = useState([])
  const [ratio, setRatio] = useState(16 / 9)
  const [i, setI] = useState(0)
  const [full, setFull] = useState(false)
  const [hover, setHover] = useState(false)
  // Phones and tablets have no hover: their arrows always show.
  const touchOnly = typeof window !== 'undefined' && window.matchMedia?.('(hover: none)').matches
  const touch = useRef(null)
  const stage = useRef(null)

  useEffect(() => {
    const ctrl = new AbortController()
    let doc = null, cancelled = false
    const made = []
    setState({ status: 'loading' }); setSlides([]); setI(0)
    ;(async () => {
      try {
        const [pdfjs, worker, bytes] = await Promise.all([
          import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url'), fetchPdfBytes(url, ctrl.signal),
        ])
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default
        doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false }).promise
        if (cancelled) return
        const first = (await doc.getPage(1)).getViewport({ scale: 1 })
        if (first.height > first.width) { setState({ status: 'document' }); return }
        setRatio(first.width / first.height)
        const width = Math.min(2400, Math.max(1280, Math.round(window.screen.width * (window.devicePixelRatio || 1))))
        setState({ status: 'ready', total: doc.numPages })
        for (let n = 1; n <= doc.numPages; n += 1) {
          if (cancelled) return
          const src = await renderPage(doc, n, width)
          made.push(src)
          setSlides(s => [...s, src])
        }
      } catch (e) {
        if (cancelled || e?.name === 'AbortError') return
        setState({ status: 'error' })
        onFail?.(e)
      }
    })()
    return () => {
      cancelled = true; ctrl.abort(); doc?.destroy?.()
      made.forEach(u => u.startsWith('blob:') && URL.revokeObjectURL(u))
    }
  }, [url, onFail])

  const total = state.total || 0
  const go = useCallback((d) => setI(n => Math.max(0, Math.min(total - 1, n + d))), [total])

  useEffect(() => {
    if (!full) return
    const onKey = (e) => {
      if (e.key === 'Escape') setFull(false)
      else if (['ArrowRight', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); go(1) }
      else if (['ArrowLeft', 'PageUp'].includes(e.key)) { e.preventDefault(); go(-1) }
    }
    window.addEventListener('keydown', onKey)
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prev }
  }, [full, go])

  if (state.status === 'document') return <div style={{ height: 720, display: 'flex', flexDirection: 'column', borderRadius: 14, overflow: 'hidden', border: '1px solid var(--border)' }}><PdfViewer url={url} onFail={onFail} /></div>
  if (state.status === 'error') return null

  const onTouchStart = (e) => { touch.current = e.touches[0].clientX }
  const onTouchEnd = (e) => {
    if (touch.current == null) return
    const dx = e.changedTouches[0].clientX - touch.current
    touch.current = null
    if (Math.abs(dx) > 40) go(dx < 0 ? 1 : -1)
  }

  const slide = (fit) => (
    <div ref={fit ? null : stage} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      tabIndex={0} role="region" aria-roledescription="slide deck" aria-label={`${title}, slide ${i + 1} of ${total || '…'}`}
      onKeyDown={e => { if (e.key === 'ArrowRight') { e.preventDefault(); go(1) } if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1) } }}
      style={fit
        ? { position: 'relative', width: `min(100vw, calc((100dvh - 120px) * ${ratio}))`, aspectRatio: String(ratio), outline: 'none' }
        : { position: 'relative', width: '100%', aspectRatio: String(ratio), borderRadius: 14, overflow: 'hidden', outline: 'none',
            background: '#0f1220', boxShadow: '0 1px 2px rgba(0,0,0,.06), 0 12px 40px -12px rgba(15,18,32,.35)' }}>
      {slides[i]
        ? <img src={slides[i]} alt={`Slide ${i + 1}`} draggable={false}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', userSelect: 'none', borderRadius: fit ? 10 : 0 }} />
        : <div className="skeleton" style={{ position: 'absolute', inset: 0 }} />}
      {/* Tap the right or left side to move on or back. */}
      <button type="button" aria-label="Previous slide" onClick={() => go(-1)} disabled={i === 0}
        style={{ ...btn, position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', opacity: (hover || fit || touchOnly) && i > 0 ? 1 : 0, pointerEvents: i > 0 ? 'auto' : 'none' }}>
        <ChevronLeft size={20} strokeWidth={2.2} />
      </button>
      <button type="button" aria-label="Next slide" onClick={() => go(1)} disabled={i >= total - 1}
        style={{ ...btn, position: 'absolute', right: 12, top: '50%', transform: 'translateY(-50%)', opacity: (hover || fit || touchOnly) && i < total - 1 ? 1 : 0, pointerEvents: i < total - 1 ? 'auto' : 'none' }}>
        <ChevronRight size={20} strokeWidth={2.2} />
      </button>
      {!fit && (
        <div style={{ position: 'absolute', right: 12, bottom: 12, display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ ...btn, width: 'auto', height: 32, padding: '0 12px', fontSize: 12, fontWeight: 600, letterSpacing: '.02em', cursor: 'default' }}>
            {i + 1} / {total || '…'}
          </span>
          <button type="button" aria-label="Present full screen" onClick={() => setFull(true)} style={{ ...btn, width: 32, height: 32 }}>
            <Maximize2 size={15} strokeWidth={2.2} />
          </button>
        </div>
      )}
    </div>
  )

  const thumbs = (dark) => total > 1 && (
    <div style={{ display: 'flex', gap: 8, overflowX: 'auto', padding: '10px 2px 4px', scrollbarWidth: 'thin', justifyContent: dark ? 'center' : 'flex-start' }}>
      {Array.from({ length: total }, (_, n) => (
        <button key={n} type="button" onClick={() => setI(n)} aria-label={`Go to slide ${n + 1}`} aria-current={n === i}
          style={{ flex: '0 0 auto', width: 96, aspectRatio: String(ratio), padding: 0, borderRadius: 8, overflow: 'hidden', cursor: 'pointer',
            border: `2px solid ${n === i ? 'var(--accent, #6366f1)' : 'transparent'}`, opacity: n === i ? 1 : 0.8,
            background: dark ? '#1b1e2b' : 'var(--bg-subtle, #f1f1f4)', transition: 'opacity .15s, border-color .15s' }}>
          {slides[n] && <img src={slides[n]} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />}
        </button>
      ))}
    </div>
  )

  return (
    <div className="ft-deck">
      {slide(false)}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>{thumbs(false)}</div>
        {downloadHref && (
          <a href={downloadHref} target="_blank" rel="noopener noreferrer" aria-label="Download the file" title="Download"
            style={{ flex: '0 0 auto', display: 'grid', placeItems: 'center', width: 34, height: 34, borderRadius: 10, color: 'var(--text-2)', border: '1px solid var(--border)' }}>
            <Download size={15} />
          </a>
        )}
      </div>
      {full && createPortal(
        <div role="dialog" aria-modal="true" aria-label={title}
          style={{ position: 'fixed', inset: 0, zIndex: 10000, background: '#07080d', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
            padding: 'max(12px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left))' }}>
          <button type="button" aria-label="Close" onClick={() => setFull(false)}
            style={{ ...btn, position: 'absolute', top: 'max(14px, env(safe-area-inset-top))', right: 'max(14px, env(safe-area-inset-right))' }}>
            <X size={18} />
          </button>
          {slide(true)}
          <div style={{ color: 'rgba(255,255,255,.7)', fontSize: 12, fontWeight: 600, marginTop: 10 }}>{i + 1} / {total}</div>
          <div style={{ maxWidth: '100%' }}>{thumbs(true)}</div>
        </div>, document.body)}
    </div>
  )
}
