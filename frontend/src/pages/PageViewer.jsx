import { useState, useEffect, useRef, lazy, Suspense } from 'react'
import { useParams } from 'react-router-dom'
import { api, API_BASE_URL } from '../services/api'
import { escapeAttr, safeUrl } from '../utils/sanitize'
import { usePageMeta } from '../hooks/usePageMeta'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { makeSessionKey, startEngagement, visitorId } from './engagementTracker'
import { coverBackground } from '../components/pages/PageHeading'
import { pageRenderUrl, PAGE_SANDBOX } from '../utils/pageHtml'
import { docHeadings, docWordCount, docExcerpt } from '../components/blocks/docText'
import ArtifactFrame from '../components/artifacts/ArtifactFrame'
import { PublicBreadcrumbs, PublicSubPages } from '../components/pagetree/PublicPageFamily'
import { PV_THEME, BrandScreen, LockIcon, ClockIcon, SearchIcon } from '../components/public/BrandScreen'
import { RequestPane, MailIcon, SentIcon, primary, linkBtn } from './sharedview/ProtectedLink'

// Block documents render through the editor's own schema in read-only mode,
// loaded only when a page of that type is opened.
const BlockViewer = lazy(() => import('../components/blocks/BlockViewer'))
// Sheets and databases likewise: a visitor downloads only the viewer for the
// page in front of them.
const SheetView = lazy(() => import('../components/sheet/SheetView'))
const PublicDatabase = lazy(() => import('../components/database/PublicDatabase'))
const Waiting = () => <div aria-busy="true" style={{ minHeight: 200 }} />

// The page request starts as soon as this module loads (before React has
// rendered anything), and a request that hangs gives up so the visitor gets
// a Retry rather than an endless skeleton.
const LOAD_TIMEOUT_MS = 15000
let early = null   // { slug, promise }
function fetchPublic(slug) {
  if (early && early.slug === slug) { const p = early.promise; early = null; return p }
  return Promise.race([
    Promise.resolve().then(() => api.pages.publicGet(slug)),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), LOAD_TIMEOUT_MS)),
  ])
}
try {
  const m = typeof window !== 'undefined' && window.location.pathname.match(/^\/p\/([^/?#]+)/)
  if (m) {
    const slug = decodeURIComponent(m[1])
    early = { slug, promise: fetchPublic(slug) }
    early.promise.catch(() => {})
  }
} catch { /* no window or an odd path: fetch on mount instead */ }

// Page asset/storage URLs are backend-relative (/api/...). The published page
// is served from a DIFFERENT origin than the backend, so a relative src 404s.
// Rewrite any backend-relative /api/ URL to the absolute backend URL. Works for
// both old (relative) and new (already-absolute) content.
function absAsset(url) {
  if (!url) return url
  if (/^(https?:)?\/\//i.test(url) || url.startsWith('data:')) return url
  if (url.startsWith('/api/')) return `${API_BASE_URL}${url}`
  return url
}


// ---------------------------------------------------------------------------
// Markdown renderer — full featured
// ---------------------------------------------------------------------------
function renderMarkdown(raw) {
  if (!raw) return ''
  let s = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  // Neutralise raw HTML up front: escaping "<" means no user markup can become a
  // live tag or <script>. Markdown structural chars (>, |, #, *, backtick) stay
  // intact so parsing still works — every tag emitted below is our own. URLs and
  // alt text are additionally attribute-escaped + scheme-checked in inline().
  s = s.replace(/</g, '&lt;')
  s = s.replace(/```(\w*)\n([\s\S]*?)```/gm, (_, lang, code) =>
    `\x02PRE${lang ? ` data-lang="${lang}"` : ''}>${code.trimEnd()}\x03\n`)
  // Isolate headings and horizontal rules onto their own blocks so a heading
  // line that is followed (without a blank line) by an image/paragraph still
  // renders correctly instead of falling through as raw text.
  s = s.replace(/^(#{1,6} .+)$/gm, '\n\n$1\n\n')
  s = s.replace(/^[ \t]*([-*_]){3,}[ \t]*$/gm, '\n\n$1$1$1\n\n')
  const blocks = s.split(/\n{2,}/)
  const out = blocks.map(block => {
    const t = block.trim()
    if (!t) return ''
    if (t.startsWith('\x02PRE')) {
      return t.replace(/\x02PRE([^>]*)>([\s\S]*?)\x03/, (_, attrs, code) =>
        `<pre class="code-block"${attrs}><code>${code}</code></pre>`)
    }
    if (/^#{1,6} /.test(t)) {
      return t.replace(/^(#{1,6}) (.+)$/, (_, h, text) => {
        const id = text.toLowerCase().replace(/[^\w\s-]/g,'').replace(/\s+/g,'-').slice(0,50)
        return `<h${h.length} id="h-${id}">${inline(text)}</h${h.length}>`
      })
    }
    if (t.startsWith('> ')) return `<blockquote>${inline(t.replace(/^> /gm, ''))}</blockquote>`
    if (/^[-*_]{3,}$/.test(t)) return '<hr>'
    // Table
    const lines = t.split('\n')
    if (lines.length >= 2 && lines[0].includes('|') && /^\|?[\s|:-]+\|/.test(lines[1])) {
      const heads = lines[0].split('|').map(c => c.trim()).filter(Boolean)
      const body = lines.slice(2).filter(l => l.includes('|'))
      return `<table><thead><tr>${heads.map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${
        body.map((r, ri) => `<tr class="${ri%2?'even':''}"><td>${r.split('|').map(c=>c.trim()).filter(Boolean).map(c=>inline(c)).join('</td><td>')}</td></tr>`).join('')
      }</tbody></table>`
    }
    if (/^[\-*+] /.test(t)) {
      const items = t.split('\n').filter(l => /^[\-*+] /.test(l))
      return `<ul>${items.map(l => `<li>${inline(l.replace(/^[\-*+] /, ''))}</li>`).join('')}</ul>`
    }
    if (/^\d+\. /.test(t)) {
      const items = t.split('\n').filter(l => /^\d+\. /.test(l))
      return `<ol>${items.map(l => `<li>${inline(l.replace(/^\d+\. /, ''))}</li>`).join('')}</ol>`
    }
    // Checkbox list
    if (/^- \[[ xX]\] /.test(t)) {
      return `<ul class="checklist">${t.split('\n').filter(l=>/^- \[/.test(l)).map(l => {
        const done = /^- \[[xX]\]/.test(l)
        return `<li class="${done?'done':''}">${inline(l.replace(/^- \[[ xX]\] /,''))}</li>`
      }).join('')}</ul>`
    }
    return `<p>${inline(t.replace(/\n/g, '<br>'))}</p>`
  })
  return out.filter(Boolean).join('\n')
}

function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, url) => `<img src="${escapeAttr(safeUrl(absAsset(url)))}" alt="${escapeAttr(alt)}" loading="lazy">`)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, txt, url) => `<a href="${escapeAttr(safeUrl(absAsset(url)))}" target="_blank" rel="noopener noreferrer">${txt}</a>`)
    .replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>')
    .replace(/==(.+?)==/g, '<mark>$1</mark>')
}

const MD_CSS = `
.md{color:var(--pv-ink);line-height:1.85;font-size:clamp(15px,2.5vw,17px);font-family:var(--font-sans)}
.md h1,.md h2,.md h3,.md h4,.md h5,.md h6{font-weight:800;color:var(--pv-ink);line-height:1.2;margin:1.6em 0 .5em}
.md h1{font-size:clamp(24px,4vw,38px);border-bottom:2px solid var(--pv-line);padding-bottom:.35em}
.md h2{font-size:clamp(20px,3vw,28px);border-bottom:1px solid var(--pv-line);padding-bottom:.25em}
.md h3{font-size:clamp(16px,2.5vw,22px)}
.md h4{font-size:1.1em}
.md p{margin:.85em 0}
.md a{color:#2563eb;text-decoration:underline;text-underline-offset:2px}.md a:hover{color:#1d4ed8}
.md strong{font-weight:700}.md em{font-style:italic}.md del{text-decoration:line-through;opacity:.6}
.md mark{background:#fef08a;padding:.05em .2em;border-radius:2px}
.md ul,.md ol{padding-left:1.6em;margin:.8em 0}
.md li{margin:.35em 0}
.md blockquote{border-left:4px solid var(--pv-mute);margin:1.2em 0;padding:.6em 1.2em;background:var(--pv-subtle);color:var(--pv-text);border-radius:0 8px 8px 0;font-style:italic}
.md code{background:var(--pv-subtle);padding:.15em .4em;border-radius:4px;font-family:ui-monospace,"SF Mono",Menlo,monospace;font-size:.875em;color:#be185d}
.md pre.code-block{background:#0f172a;color:#e2e8f0;border-radius:12px;padding:1.2em 1.6em;overflow-x:auto;margin:1.4em 0;position:relative}
.md pre.code-block::before{content:attr(data-lang);position:absolute;top:8px;right:12px;font-size:10px;color:#475569;text-transform:uppercase;letter-spacing:.08em;font-family:ui-monospace,monospace}
.md pre.code-block code{background:none;padding:0;color:inherit;font-size:.875em;font-family:ui-monospace,"SF Mono",Menlo,monospace}
.md hr{border:none;border-top:2px solid var(--pv-line);margin:2.5em 0}
.md img{max-width:100%;height:auto;border-radius:10px;margin:.8em 0;display:block}
.md table{width:100%;border-collapse:collapse;margin:1.2em 0;font-size:.95em;border-radius:8px;overflow:hidden;border:1px solid var(--pv-line)}
.md th{background:var(--pv-subtle);font-weight:700;padding:10px 14px;border:1px solid var(--pv-line);text-align:left;color:var(--pv-text)}
.md td{padding:9px 14px;border:1px solid var(--pv-line)}
.md tr.even td{background:var(--pv-subtle)}
.md ul.checklist{list-style:none;padding-left:.5em}
.md ul.checklist li{display:flex;gap:8px;align-items:flex-start;padding:.2em 0}
.md ul.checklist li::before{content:"☐";font-size:1.1em;flex-shrink:0;margin-top:.05em}
.md ul.checklist li.done::before{content:"☑";color:#10b981}
.md ul.checklist li.done{text-decoration:line-through;color:var(--pv-mute)}
`

// ---------------------------------------------------------------------------
// HTML — author content in an isolated frame
// ---------------------------------------------------------------------------
function HTMLPage({ slug, token, title }) {
  // The frame fills the viewport and does its own scrolling, rather than being
  // grown to the height of its content. Growing it made the outer page scroll
  // instead, which means the framed document's viewport never moves — so
  // position:sticky headers never stick, 100vh sections are as tall as the
  // whole document, and anything driven by scroll position never fires. Given
  // its own viewport the page behaves exactly as it would standing alone.
  return (
    <iframe
      title={title || 'Published page'}
      src={pageRenderUrl(slug, token)}
      sandbox={PAGE_SANDBOX}
      style={{
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        border: 'none',
        display: 'block',
      }}
    />
  )
}

// ---------------------------------------------------------------------------
// Reading progress bar
// ---------------------------------------------------------------------------
function ReadingProgress() {
  const [pct, setPct] = useState(0)
  useEffect(() => {
    const update = () => {
      const el = document.documentElement
      const scrolled = el.scrollTop || document.body.scrollTop
      const total = el.scrollHeight - el.clientHeight
      setPct(total > 0 ? Math.min(100, (scrolled / total) * 100) : 0)
    }
    window.addEventListener('scroll', update, { passive: true })
    return () => window.removeEventListener('scroll', update)
  }, [])
  return (
    <div style={{ position:'fixed', top:0, left:0, right:0, height:3, zIndex:9999, background:'var(--pv-line)' }}>
      <div style={{ height:'100%', background:'linear-gradient(90deg,#2563eb,#7c3aed)', width:`${pct}%`, transition:'width .1s' }} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Table of Contents (parsed from markdown headings)
// ---------------------------------------------------------------------------
function extractTOC(content) {
  if (!content) return []
  const headings = []
  const lines = content.split('\n')
  for (const line of lines) {
    const m = line.match(/^(#{1,3}) (.+)$/)
    if (m) {
      const level = m[1].length
      const text = m[2].replace(/\*\*|__|\*|_|`/g, '').trim()
      const id = 'h-' + text.toLowerCase().replace(/[^\w\s-]/g,'').replace(/\s+/g,'-').slice(0,50)
      headings.push({ level, text, id })
    }
  }
  return headings
}

function TableOfContents({ items, inline = false }) {
  // Beside the text on a wide screen; on a phone, a box above it, closed.
  const [open, setOpen] = useState(!inline)
  const [active, setActive] = useState('')

  useEffect(() => {
    const obs = new IntersectionObserver(entries => {
      for (const e of entries) { if (e.isIntersecting) setActive(e.target.id) }
    }, { rootMargin:'-20% 0px -60% 0px' })
    const headings = document.querySelectorAll('.md h1, .md h2, .md h3, .ft-blocks .ft-prose > h1, .ft-blocks .ft-prose > h2, .ft-blocks .ft-prose > h3')
    headings.forEach(h => obs.observe(h))
    return () => obs.disconnect()
  }, [items])

  if (!items.length) return null

  return (
    <nav aria-label="Contents" style={inline ? { margin:'0 0 28px' } : { position:'sticky', top:24, alignSelf:'flex-start', width:220, flexShrink:0 }}>
      <div style={{ background:'var(--pv-card)', border:'1px solid var(--pv-line)', borderRadius:12, padding: inline ? '12px 14px' : '16px', fontSize:13 }}>
        <button onClick={()=>setOpen(o=>!o)} aria-expanded={open} style={{ display:'flex', alignItems:'center', justifyContent:'space-between', width:'100%', background:'none', border:'none', cursor:'pointer', padding:0, fontWeight:700, fontSize: inline ? 14 : 13, color:'var(--pv-ink)', marginBottom:open?12:0, minHeight: inline ? 28 : undefined }}>
          <span>Contents{inline ? ` · ${items.length} sections` : ''}</span>
          <span style={{ fontSize:12, color:'var(--pv-mute)' }}>{open?'▲':'▼'}</span>
        </button>
        {open && (
          <ul style={{ listStyle:'none', margin:0, padding:0 }}>
            {items.map((item,i)=>(
              <li key={i} style={{ paddingLeft:(item.level-1)*12 }}>
                <a href={`#${item.id}`} onClick={e=>{e.preventDefault();document.getElementById(item.id)?.scrollIntoView({behavior:'smooth',block:'start'}); if (inline) setOpen(false)}}
                  style={{ display:'block', padding: inline ? '7px 6px' : '4px 6px', borderRadius:6, fontSize: inline ? 14 : 12, color:active===item.id?'#2563eb':'var(--pv-text)', background:active===item.id?'var(--pv-accent-soft)':'transparent', textDecoration:'none', fontWeight:active===item.id?600:400, lineHeight:1.4, marginBottom:2 }}>
                  {item.text}
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </nav>
  )
}

// ---------------------------------------------------------------------------
// Password prompt
// ---------------------------------------------------------------------------
function PasswordPrompt({ title, slug, onSubmit, error, loading, onGone }) {
  const [pw, setPw] = useState('')
  const [show, setShow] = useState(false)
  const [pane, setPane] = useState('password')
  const [sentTo, setSentTo] = useState('')
  const heading = useRef(null)
  const moved = useRef(false)
  // Moving between screens puts focus on the new heading, so a screen reader
  // announces where the visitor is.
  useEffect(() => {
    if (!moved.current) { moved.current = true; return }
    if (pane !== 'request') heading.current?.focus()
  }, [pane])

  if (pane === 'request') return (
    <BrandScreen headingRef={heading} icon={<MailIcon />} title="Request the password"
      message="Tell the owner who you are. If they approve, you’ll get the password by email.">
      <RequestPane token={slug} noun="page" sendRequest={(data) => api.pages.publicRequestAccess(slug, data)}
        onBack={() => setPane('password')} onGone={onGone}
        onSent={(email) => { setSentTo(email); setPane('sent') }} />
    </BrandScreen>
  )
  if (pane === 'sent') return (
    <BrandScreen headingRef={heading} icon={<SentIcon />} title="Request sent">
      <p role="status" style={{ margin: 0, fontSize: 14.5, lineHeight: 1.6, color: 'var(--pv-mute)' }}>
        If the owner approves, the password will be emailed to <strong style={{ color: 'var(--pv-ink)', overflowWrap: 'anywhere' }}>{sentTo}</strong>.
        You can close this page.
      </p>
      <button type="button" onClick={() => setPane('password')} style={{ ...primary(false), marginTop: 22 }}>I have the password</button>
    </BrandScreen>
  )
  return (
    <BrandScreen headingRef={heading} icon={<LockIcon />} title={title || 'Protected page'} message="This page is password protected. Enter the password you were given to open it.">
      <form onSubmit={e => { e.preventDefault(); if (pw) onSubmit(pw) }} style={{ marginTop: 24, textAlign: 'left' }}>
        <label htmlFor="pv-pw" style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--pv-text)', marginBottom: 6 }}>Password</label>
        <div style={{ position: 'relative' }}>
          <input id="pv-pw" type={show ? 'text' : 'password'} value={pw} onChange={e => setPw(e.target.value)} autoFocus autoComplete="current-password"
            aria-invalid={!!error} aria-describedby={error ? 'pv-pw-err' : undefined}
            style={{ display: 'block', width: '100%', padding: '12px 64px 12px 14px', border: `1px solid ${error ? '#ef4444' : 'var(--pv-line)'}`, borderRadius: 10, fontSize: 15, boxSizing: 'border-box', outline: 'none', background: 'var(--pv-subtle)', color: 'var(--pv-ink)' }} />
          <button type="button" onClick={() => setShow(v => !v)} aria-label={show ? 'Hide password' : 'Show password'}
            style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--pv-mute)', fontSize: 12, fontWeight: 600, cursor: 'pointer', padding: '6px 8px' }}>
            {show ? 'Hide' : 'Show'}
          </button>
        </div>
        {error && <div id="pv-pw-err" role="alert" style={{ color: '#ef4444', fontSize: 13, marginTop: 8 }}>{error}</div>}
        <button type="submit" disabled={loading || !pw}
          style={{ width: '100%', marginTop: 14, padding: '12px 0', background: 'linear-gradient(90deg,#2563eb,#4f46e5)', opacity: loading || !pw ? 0.6 : 1, color: '#fff', border: 'none', borderRadius: 10, fontSize: 15, fontWeight: 700, cursor: loading || !pw ? 'default' : 'pointer' }}>
          {loading ? 'Checking…' : 'Open page'}
        </button>
      </form>
      <p style={{ margin: '14px 0 0', fontSize: 14, color: 'var(--pv-mute)' }}>
        Don’t have the password?{' '}
        <button type="button" onClick={() => setPane('request')} style={linkBtn}>Request it</button>
      </p>
    </BrandScreen>
  )
}

// ---------------------------------------------------------------------------
// Page content renderer
// ---------------------------------------------------------------------------
function PageContent({ page, slug }) {
  const { content_type, content } = page
  // Checked before the empty-content guard: a protected web page arrives with
  // its source blanked and is shown only through its render URL.
  if (content_type === 'html') return <HTMLPage slug={slug} token={page.render_token} title={page.title} />
  // An artifact is a Web Page that keeps its state on the visitor's device.
  // The frame shows a skeleton while it loads, and Try again / Open in a new
  // tab if it never does.
  if (content_type === 'artifact') {
    return <ArtifactFrame slug={slug} token={page.render_token} title={page.title || 'Artifact'} fullBleed openHref={pageRenderUrl(slug, page.render_token)} />
  }
  // A database's rows arrive with it; its content field is empty.
  if (content_type === 'database') return <Suspense fallback={<Waiting />}><PublicDatabase page={page} /></Suspense>
  if (!content) return <div style={{ color: 'var(--pv-mute)', fontSize: 14, padding: '40px 0', textAlign: 'center' }}>This page has no content.</div>
  if (content_type === 'csv') {
    return <Suspense fallback={<Waiting />}><SheetView text={content} meta={page.metadata?.sheet} protect={!!page.metadata?.protect_source} title={page.title} theme="public" /></Suspense>
  }
  if (content_type === 'doc') {
    return (
      <Suspense fallback={<div aria-busy="true" style={{ minHeight: 200 }} />}>
        <BlockViewer content={content} variant="public" protect={!!page.metadata?.protect_source} />
      </Suspense>
    )
  }
  if (content_type === 'text') {
    return (
      <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 14, lineHeight: 1.7, color: 'var(--pv-ink)', background: 'var(--pv-subtle)', border: '1px solid var(--pv-line)', borderRadius: 10, padding: '20px 24px', margin: 0, fontFamily: 'ui-monospace,"SF Mono",Menlo,monospace' }}>
        {content}
      </pre>
    )
  }
  return (
    <>
      <style>{MD_CSS}</style>
      <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(content) }} />
    </>
  )
}

// ---------------------------------------------------------------------------
// Floating Share button
// ---------------------------------------------------------------------------
function FloatingShare() {
  const [toast, setToast] = useState('')
  const copy = () => {
    navigator.clipboard.writeText(window.location.href).then(() => {
      setToast('Link copied!')
      setTimeout(() => setToast(''), 2500)
    })
  }
  return (
    <>
      <button onClick={copy} title="Share this page"
        style={{ position:'fixed', bottom:24, right:24, zIndex:999, background:'#2563eb', color:'#fff', border:'none', borderRadius:50, padding:'11px 18px', fontSize:13, fontWeight:700, cursor:'pointer', boxShadow:'0 4px 16px rgba(37,99,235,0.4)', display:'flex', alignItems:'center', gap:6 }}>
        ↗ Share
      </button>
      {toast && (
        <div style={{ position:'fixed', bottom:76, right:24, zIndex:1000, background:'var(--pv-ink)', color:'var(--pv-subtle)', padding:'8px 14px', borderRadius:8, fontSize:13, fontWeight:500, boxShadow:'0 4px 12px rgba(0,0,0,0.25)' }}>
          {toast}
        </div>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------
// A visitor's light/dark choice for published pages. Pages open light until
// they pick dark; the choice is remembered on this browser.
function ThemeSwitch() {
  const sysDark = () => !!window.matchMedia?.('(prefers-color-scheme: dark)').matches
  const [mode, setMode] = useState(() => {
    try { const v = localStorage.getItem('pv-theme'); if (v === 'light' || v === 'dark') return v } catch { /* storage off */ }
    return 'light'   // shared pages open light; a visitor can switch
  })
  const [dark, setDark] = useState(() => (mode ? mode === 'dark' : sysDark()))
  useEffect(() => {
    const root = document.documentElement
    if (mode) root.setAttribute('data-pv-theme', mode)
    else root.removeAttribute('data-pv-theme')
    setDark(mode ? mode === 'dark' : sysDark())
    return () => root.removeAttribute('data-pv-theme')
  }, [mode])
  const flip = () => {
    const next = dark ? 'light' : 'dark'
    try { localStorage.setItem('pv-theme', next) } catch { /* storage off */ }
    setMode(next)
  }
  return (
    <button type="button" onClick={flip} aria-label={dark ? 'Switch to light mode' : 'Switch to dark mode'} title={dark ? 'Light mode' : 'Dark mode'}
      style={{ position: 'fixed', top: 'max(14px, env(safe-area-inset-top))', right: 'max(14px, env(safe-area-inset-right))', zIndex: 50,
        width: 38, height: 38, borderRadius: 999, display: 'grid', placeItems: 'center', cursor: 'pointer',
        border: '1px solid var(--pv-line)', background: 'color-mix(in srgb, var(--pv-card) 80%, transparent)', color: 'var(--pv-ink)',
        backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)', boxShadow: '0 2px 10px rgba(0,0,0,.08)' }}>
      {dark
        ? <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2v2.2M12 19.8V22M4.2 4.2l1.6 1.6M18.2 18.2l1.6 1.6M2 12h2.2M19.8 12H22M4.2 19.8l1.6-1.6M18.2 5.8l1.6-1.6"/></svg>
        : <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z"/></svg>}
    </button>
  )
}

function ViewerShell({ title, publishedAt, description, isHtml, contentType, content, fullWidth, cover, icon, children, above }) {
  const isDoc = contentType === 'doc'
  const wide = contentType === 'csv' || contentType === 'database'
  const toc = contentType === 'markdown' ? extractTOC(content || '') : isDoc ? docHeadings(content || '') : []
  const narrowScreen = useMediaQuery('(max-width: 900px)')
  const phone = useMediaQuery('(max-width: 640px)')
  const showTOC = toc.length >= 3 && !fullWidth && !narrowScreen
  const inlineTOC = toc.length >= 3 && (narrowScreen || fullWidth)
  const wordCount = isDoc ? docWordCount(content || '') : content ? content.trim().split(/\s+/).filter(Boolean).length : 0
  const readMins = Math.max(1, Math.round(wordCount / 200))

  // Title and description go through the shared hook, which restores the
  // previous values instead of deleting the nodes. The old version removed
  // og:title/og:description/og:url outright on unmount, taking the app's own
  // share metadata with them until the next full reload.
  //
  // HTML pages get a title too. A framed document's own <title> cannot reach
  // the tab, so without this a published landing page sat under whatever the
  // app last set. It takes the page's title unadorned — a marketing page has
  // no business advertising the tool that published it.
  usePageMeta({
    title: title ? (isHtml ? title : `${title} — FinTrack Pages`) : undefined,
    description: title ? (description || (isDoc && docExcerpt(content || '', 160)) || `${title} — shared via FinTrack Pages`) : undefined,
  })

  // og:url and og:type are specific to a published page and have no equivalent
  // in the shared hook, so they are managed here — restoring, not removing.
  useEffect(() => {
    if (!title || isHtml) return
    const prev = {}
    const set = (prop, val) => {
      let el = document.head.querySelector(`meta[property="${prop}"]`)
      if (!el) { el = document.createElement('meta'); el.setAttribute('property', prop); document.head.appendChild(el) }
      prev[prop] = el.getAttribute('content')
      el.setAttribute('content', val)
    }
    set('og:url', window.location.href)
    set('og:type', 'article')
    return () => {
      for (const [prop, val] of Object.entries(prev)) {
        const el = document.head.querySelector(`meta[property="${prop}"]`)
        if (el && val !== null) el.setAttribute('content', val)
      }
    }
  }, [title, isHtml])

  if (isHtml) {
    return <>{children}</>
  }

  const coverBg = coverBackground(cover || '', API_BASE_URL)
  return (
    <div style={{ minHeight: '100vh', background: 'var(--pv-bg)', fontFamily: 'var(--font-sans)', color: 'var(--pv-ink)' }}>
      <ReadingProgress />
      <ThemeSwitch />
      {coverBg && (
        <div role="img" aria-label="Page cover" style={{ height: phone ? 150 : 240,
          background: coverBg, backgroundSize: 'cover', backgroundPosition: 'center' }} />
      )}
      {/* Tables (databases, sheets) use the whole screen width; reading
          pages keep a comfortable line length. */}
      <div style={{ maxWidth: (isDoc && fullWidth) || wide ? 'none' : showTOC ? 1060 : isDoc ? 768 : 820, margin: '0 auto', padding: phone ? `${coverBg ? 20 : 64}px 16px 96px` : `${coverBg ? 28 : 52}px ${(isDoc && fullWidth) || wide ? 'clamp(16px,3vw,48px)' : '24px'} 80px`, display:'flex', gap:48, alignItems:'flex-start' }}>
        {/* Main content */}
        <div style={{ flex:1, minWidth:0 }}>
          {title && (
            <header style={{ marginBottom: 40 }}>
              {above}
              {icon && <div aria-hidden="true" style={{ fontSize: phone ? 46 : 60, lineHeight: 1, marginTop: coverBg ? (phone ? -44 : -58) : 0, marginBottom: 8, position: 'relative' }}>{icon}</div>}
              <h1 style={{ margin: 0, fontSize: 'clamp(26px,4.5vw,38px)', fontWeight: 680, lineHeight: 1.18, color: 'var(--pv-ink)', letterSpacing: '-0.02em' }}>{title}</h1>
              <div style={{ display:'flex', gap:'6px 14px', marginTop:10, flexWrap:'wrap', alignItems:'center', fontSize:13.5, color:'var(--pv-mute)' }}>
                {publishedAt && <span>{new Date(publishedAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}</span>}
                {(contentType==='markdown' || isDoc) && wordCount>0 && <><span aria-hidden="true">·</span><span>{readMins} min read</span></>}
              </div>
              {description && <p style={{ marginTop: 12, fontSize: 17, color: 'var(--pv-mute)', lineHeight: 1.6 }}>{description}</p>}
              <hr style={{ marginTop: 26, marginBottom: 0, border: 'none', borderTop: '1px solid var(--pv-line)' }} />
            </header>
          )}
          {inlineTOC && <TableOfContents items={toc} inline />}
          <main>{children}</main>
          <footer style={{ marginTop: 72, paddingTop: 20, borderTop: '1px solid var(--pv-line)', display:'flex', alignItems:'center', justifyContent:'space-between', flexWrap:'wrap', gap:10 }}>
            <span style={{ fontSize: 12, color: 'var(--pv-mute)' }}>Powered by FinTrack Pages</span>
            <button onClick={()=>window.scrollTo({top:0,behavior:'smooth'})}
              style={{ fontSize:12, color:'var(--pv-mute)', background:'none', border:'1px solid var(--pv-line)', borderRadius:6, padding:'4px 10px', cursor:'pointer' }}>
              ↑ Back to top
            </button>
          </footer>
        </div>
        {/* Table of Contents sidebar */}
        {showTOC && <TableOfContents items={toc} />}
      </div>
      <FloatingShare />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const AUTO_RETRIES = 3

/** 'page' | 'notfound' | 'unavailable' for what the public page request answered. */
export function loadOutcome(data) {
  if (!data || typeof data !== 'object') return 'unavailable'
  const code = Number(data.error?.code ?? data.status_code ?? 0)
  if (code === 429 || code >= 500) return 'unavailable'
  if (data.detail || data.error) return 'notfound'
  if (data.id || data.requires_password) return 'page'
  // An empty or foreign body (a proxy's error page) is not an answer.
  return 'unavailable'
}

export default function PageViewer() {
  const { slug } = useParams()
  const [state, setState] = useState('loading')
  const [page, setPage] = useState(null)
  const [pwError, setPwError] = useState('')
  const [pwLoading, setPwLoading] = useState(false)
  const viewLogged = useRef(false)
  const engagementStop = useRef(null)

  const pwKey = `fp_pw_${slug}`
  const getSavedPw = () => { try { return sessionStorage.getItem(pwKey) } catch { return null } }

  // A failed load is "not found" only when the server says so. No answer, a
  // 5xx (a cold start, a deploy) or a body that is not ours is "unavailable":
  // retried a few times on its own, then offered as a Retry.
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!slug) { setState('notfound'); return }
    let cancelled = false
    let timer = null
    let tries = 0
    setState('loading'); setPage(null)
    viewLogged.current = false  // a sub-page link reuses this component
    engagementStop.current?.(); engagementStop.current = null
    const unavailable = () => {
      if (cancelled) return
      if (tries < AUTO_RETRIES) { timer = setTimeout(load, 1500 * 2 ** tries); tries += 1; return }
      setState('unavailable')
    }
    function load() {
      if (cancelled) return
      fetchPublic(slug)
        .then(data => {
          if (cancelled) return
          if (data?.expired) { setState('expired'); return }
          const outcome = loadOutcome(data)
          if (outcome === 'unavailable') { unavailable(); return }
          if (outcome === 'notfound') { setState('notfound'); return }
          if (data.requires_password) {
            // If this tab already unlocked the page this session, re-verify
            // silently so the visitor isn't asked again on every refresh.
            const saved = getSavedPw()
            if (saved) {
              api.pages.publicVerify(slug, saved)
                .then(v => {
                  if (cancelled) return
                  if (v?.expired) { setState('expired'); return }
                  if (v && v.id && !v.error && !v.detail) { setPage(v); setState('loaded') }
                  else { try { sessionStorage.removeItem(pwKey) } catch {} ; setPage(data); setState('requires_password') }
                })
                .catch(() => { if (!cancelled) { setPage(data); setState('requires_password') } })
              return
            }
            setPage(data); setState('requires_password'); return
          }
          setPage(data); setState('loaded')
        })
        .catch(unavailable)
    }
    load()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [slug, attempt]) // eslint-disable-line react-hooks/exhaustive-deps

  // A page open on someone's screen closes at its expiry time too, not only
  // on the next load.
  useEffect(() => {
    if (state !== 'loaded' || !page?.expires_at) return
    const ms = new Date(page.expires_at).getTime() - Date.now()
    if (!(ms > 0)) { setState('expired'); return }
    // setTimeout caps at ~24.8 days; a later expiry is caught on reload.
    if (ms > 2_000_000_000) return
    const t = setTimeout(() => setState('expired'), ms)
    return () => clearTimeout(t)
  }, [state, page?.expires_at])

  // Code protection for documents and sheets, which render here rather than in
  // the framed document (that one carries its own guard).
  useEffect(() => {
    if (state !== 'loaded' || !page?.metadata?.protect_source || page.content_type === 'html' || page.content_type === 'artifact') return
    const menu = (e) => e.preventDefault()
    const keys = (e) => {
      const k = (e.key || '').toLowerCase(), m = e.ctrlKey || e.metaKey
      if (k === 'f12' || (m && (k === 'u' || k === 's')) || (m && e.shiftKey && 'ijc'.includes(k))) e.preventDefault()
    }
    document.addEventListener('contextmenu', menu, true)
    document.addEventListener('keydown', keys, true)
    return () => { document.removeEventListener('contextmenu', menu, true); document.removeEventListener('keydown', keys, true) }
  }, [state, page?.metadata?.protect_source, page?.content_type])

  useEffect(() => {
    if (state !== 'loaded' || viewLogged.current) return
    viewLogged.current = true
    const nav = navigator
    const conn = nav.connection || nav.mozConnection || nav.webkitConnection
    const params = new URLSearchParams(window.location.search)
    const sessionKey = makeSessionKey()
    const vid = visitorId()
    const payload = {
      referer:            document.referrer || '',
      session_key:        sessionKey,
      visitor_id:         vid,
      screen_width:       window.screen.width,
      screen_height:      window.screen.height,
      viewport_width:     window.innerWidth,
      viewport_height:    window.innerHeight,
      color_depth:        window.screen.colorDepth,
      pixel_ratio:        window.devicePixelRatio,
      language:           nav.language,
      languages:          Array.from(nav.languages || []),
      timezone:           Intl.DateTimeFormat().resolvedOptions().timeZone,
      platform:           nav.platform || nav.userAgentData?.platform || '',
      touch_support:      navigator.maxTouchPoints > 0,
      cookie_enabled:     nav.cookieEnabled,
      do_not_track:       nav.doNotTrack || '',
      connection_type:    conn?.effectiveType || conn?.type || '',
      connection_downlink:conn?.downlink || null,
      page_url:           window.location.href,
      utm_source:         params.get('utm_source') || '',
      utm_medium:         params.get('utm_medium') || '',
      utm_campaign:       params.get('utm_campaign') || '',
    }

    // GPS — only if the tab ALREADY has location permission granted. We never
    // prompt the visitor: we check the Permissions API first and only read the
    // position when state === 'granted'. Falls back to IP geo otherwise.
    const send = (extra) => api.pages.publicLogView(slug, { ...payload, ...extra }).catch(() => {})
    const tryGps = () => {
      if (!navigator.geolocation) return send({})
      navigator.geolocation.getCurrentPosition(
        pos => send({
          gps_lat:      pos.coords.latitude,
          gps_lon:      pos.coords.longitude,
          gps_accuracy: pos.coords.accuracy,
        }),
        () => send({}),                              // denied / error → IP only
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 300000 },
      )
    }
    if (navigator.permissions?.query) {
      navigator.permissions.query({ name: 'geolocation' })
        .then(p => { if (p.state === 'granted') tryGps(); else send({}) })
        .catch(() => send({}))
    } else {
      send({})
    }
    // Quietly measure how the page is read (time, scroll, copy/print) and
    // report it against this same view. Only the page owner sees it.
    engagementStop.current = startEngagement(slug, sessionKey)
  }, [state, slug])

  useEffect(() => () => { engagementStop.current?.() }, [])

  const handlePasswordSubmit = (password) => {
    setPwError(''); setPwLoading(true)
    api.pages.publicVerify(slug, password)
      .then(data => {
        // The link ran out while the password screen was open.
        if (data?.expired) { setState('expired'); return }
        if (!data || data.detail || data.error || !data.id) {
          // data.error may be an object {code,type,message,...} — never render it raw
          const msg = data?.detail
            || data?.error?.message
            || (typeof data?.error === 'string' ? data.error : '')
            || 'Incorrect password. Please try again.'
          setPwError(msg)
          return
        }
        try { sessionStorage.setItem(pwKey, password) } catch {}
        setPage(data); setState('loaded')
      })
      .catch(() => setPwError('Something went wrong. Please try again.'))
      .finally(() => setPwLoading(false))
  }

  if (state === 'loading') return (
    <>
      <style>{PV_THEME}</style>
      <div aria-busy="true" aria-label="Loading page" style={{ minHeight: '100vh', background: 'var(--pv-bg)' }}>
        <div style={{ maxWidth: 820, margin: '0 auto', padding: '64px 24px' }}>
          <div className="pv-skel" style={{ height: 40, width: '62%', marginBottom: 16 }} />
          <div className="pv-skel" style={{ height: 14, width: '30%', marginBottom: 40 }} />
          {[96, 88, 92, 70, 84, 60].map((w, i) => <div key={i} className="pv-skel" style={{ height: 14, width: `${w}%`, marginBottom: 14 }} />)}
        </div>
      </div>
    </>
  )

  if (state === 'notfound') return (
    <><style>{PV_THEME}</style>
      <BrandScreen icon={<SearchIcon />} title="Page not found" message="This page doesn't exist, or it has been unpublished. Check the link, or ask the person who shared it." />
    </>
  )

  if (state === 'unavailable') return (
    <><style>{PV_THEME}</style>
      <BrandScreen icon={<ClockIcon />} title="This page couldn't load" message="The connection dropped or the service is busy. Your link is fine — try again in a moment.">
        <button type="button" onClick={() => setAttempt(n => n + 1)}
          style={{ marginTop: 18, padding: '10px 22px', background: 'linear-gradient(90deg,#2563eb,#4f46e5)', color: '#fff', border: 'none', borderRadius: 10, fontSize: 14.5, fontWeight: 700, cursor: 'pointer' }}>
          Try again
        </button>
      </BrandScreen>
    </>
  )

  if (state === 'expired') return (
    <><style>{PV_THEME}</style>
      <BrandScreen icon={<ClockIcon />} title="This link has expired" message="The person who shared this page set it to stop working after a certain time. Ask them for a new link." />
    </>
  )

  if (state === 'requires_password') return (
    <><style>{PV_THEME}</style>
      <PasswordPrompt title={page?.title} slug={slug} onSubmit={handlePasswordSubmit} error={pwError} loading={pwLoading}
        onGone={() => setState('expired')} />
    </>
  )

  const isHtml = page?.content_type === 'html' || page?.content_type === 'artifact'

  return (
    <>{!isHtml && <style>{PV_THEME}</style>}
    <ViewerShell
      title={page?.title}
      publishedAt={page?.published_at}
      description={page?.metadata?.description}
      isHtml={isHtml}
      contentType={page?.content_type}
      content={page?.content}
      fullWidth={!!page?.metadata?.full_width}
      cover={page?.cover}
      icon={page?.icon}
      above={<PublicBreadcrumbs page={page} />}
    >
      <PageContent page={page} slug={slug} />
      {!isHtml && page?.content_type !== 'database' && <PublicSubPages page={page} />}
    </ViewerShell>
    </>
  )
}
