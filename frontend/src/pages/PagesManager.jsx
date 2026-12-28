import { useState, useEffect, useCallback, useRef, useMemo, useDeferredValue, memo, lazy, Suspense } from 'react'
import { createPortal } from 'react-dom'
import { useConfirm } from '../context/ConfirmContext'
import { useAuth } from '../context/AuthContext'
import { previewRenderUrl, PAGE_SANDBOX } from '../utils/pageHtml'
import StreamingDraft from '../components/StreamingDraft'
import { formatIst, countdown, msUntil } from '../utils/ist'
import { api, API_BASE_URL } from '../services/api'
import { parseCSV, toCSV } from '../utils/sheet'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { escapeAttr, safeUrl } from '../utils/sanitize'
import { csvCell } from '../utils/csv'
import { downloadBlob } from '../utils/download'
import AgentInterviewCard from '../components/AgentInterviewCard'
const ArtifactStudio = lazy(() => import('../components/artifacts/ArtifactStudio'))
import RowPropertiesPanel from '../components/database/RowPropertiesPanel'
import NewDatabaseDialog from '../components/database/NewDatabaseDialog'
const DatabaseView = lazy(() => import('../components/database/DatabaseView'))
import {
  FileText, Globe, Table2, Type, Eye, Plus, Copy, Share2, Trash2,
  PenLine, Search, BarChart2, Lock, CheckCircle2, FileCode2,
  Download, RefreshCw, X, Link2, ExternalLink,
  Layers, Folder, FolderInput, ShieldCheck, Timer,
  MoreHorizontal, EyeOff, Check, ArrowUpDown, Hash, Maximize2, Minimize2, Blocks, Puzzle, Database,
  ArrowLeft, History, Sparkles, LayoutTemplate, Smile, AlertTriangle,
  FileUp,
} from 'lucide-react'
import Modal from '../components/Modal'
import SkeletonList from '../components/SkeletonList'
import SheetView from '../components/sheet/SheetView'
const SheetEditor = lazy(() => import('../components/sheet/SheetEditor'))
import { tint } from '../utils/color'
import { parseDoc, serializeDoc, docWordCount, docTemplates, markdownToDoc, plainTextToDoc, docToMarkdown } from '../components/blocks'

// The block editor and its read-only renderer carry the whole editor runtime,
// so they load only when a block document is actually opened.
// CollabDoc wraps the editor: live co-editing when the server is reachable,
// ordinary autosave otherwise.
const CollabDoc = lazy(() => import('../components/blocks/collab/CollabDoc'))
const BlockViewer = lazy(() => import('../components/blocks/BlockViewer'))
import { usePhone } from '../components/mobile/MobileUI'
import PagesPhone from './pagesmanager/PagesPhone'
import PageTreeShell from '../components/pagetree/PageTreeShell'
import { PageBreadcrumbs, SubPagesList } from '../components/pagetree/PageContextBits'
import CommentsToggle from '../components/comments/CommentsToggle'
import { openCommentsPanel } from '../components/comments/commentsModel'
import { useLocation, useNavigate } from 'react-router-dom'
import IconPicker from '../components/pagetree/IconPicker'
import TrashDialog from '../components/pagetree/TrashDialog'
import SharePopover, { PublishChip } from '../components/pages/SharePopover'
import QuickSwitcher from '../components/pages/QuickSwitcher'
import PageHeading from '../components/pages/PageHeading'
import { createPageSaver, newRequestId } from '../components/pages/pageSaver'
import { friendlyError, errorKind } from '../components/pages/pageErrors'
import { backupKey, writeBackup, clearBackup, moveBackup, dropLegacyBackup, backupToOffer, downloadPageCopy } from '../components/pages/pageBackup'

// Asset URLs from the upload endpoint are backend-relative (/api/...). The
// published viewer lives on a different origin, so embed the ABSOLUTE backend
// URL or images 404 against the frontend domain.
function absUrl(u) {
  if (!u) return u
  if (/^https?:\/\//.test(u)) return u
  return `${API_BASE_URL}${u}`
}

// ---------------------------------------------------------------------------
// Overlay portal
// ---------------------------------------------------------------------------
// Full-screen overlays have to leave <main> to actually be full-screen.
//
// The app shell runs a fade-in animation on <main>, and an element with a
// running animation on opacity forms a stacking context. The mobile top bar is
// a sibling of <main>, sticky at z-index 30. Once <main> is its own stacking
// context, everything inside it — however high its z-index climbs — is painted
// as a single unit BELOW that bar. That is why the page editor opened with the
// FinTrack header still sitting on top of it, stealing the first band of a
// phone screen and leaving the panel unable to reach the top of the viewport.
//
// Rendering into <body> puts the overlay in the root stacking context, where
// its z-index means what it says. It also guarantees position:fixed is measured
// against the viewport rather than an ancestor.
function Overlay({ children }) {
  if (typeof document === 'undefined') return children
  return createPortal(children, document.body)
}

// ---------------------------------------------------------------------------
// Mobile hook
// ---------------------------------------------------------------------------
// Deliberately 767px, not the 1023px lg breakpoint the rest of the app treats
// as mobile: this module switches to cards at the md breakpoint, so tablets
// keep the table. Expressed through the shared useMediaQuery primitive so the
// resize plumbing is not duplicated — matchMedia also tracks orientation
// changes a resize listener can miss.
const useIsMobile = () => useMediaQuery('(max-width: 767px)')

// ---------------------------------------------------------------------------
// Debounce hook
// ---------------------------------------------------------------------------
function useDebounce(value, delay) {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay)
    return () => clearTimeout(t)
  }, [value, delay])
  return debounced
}

// ---------------------------------------------------------------------------
// Markdown renderer
// ---------------------------------------------------------------------------
function renderMarkdown(raw) {
  if (!raw) return ''
  let s = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  // Escape "<" so no user markup becomes a live tag/<script>; markdown
  // structural chars stay intact. URLs/alt are attribute-escaped in inl().
  s = s.replace(/</g, '&lt;')
  s = s.replace(/```(\w*)\n([\s\S]*?)```/gm, (_, lang, code) =>
    `\x02PRE${lang ? ` data-lang="${lang}"` : ''}>${code.trimEnd()}\x03\n`)
  // Isolate headings + horizontal rules so a heading line followed (without a
  // blank line) by an image/paragraph still renders instead of staying raw.
  s = s.replace(/^(#{1,6} .+)$/gm, '\n\n$1\n\n')
  s = s.replace(/^[ \t]*([-*_]){3,}[ \t]*$/gm, '\n\n$1$1$1\n\n')
  return s.split(/\n{2,}/).map(block => {
    const t = block.trim(); if (!t) return ''
    if (t.startsWith('\x02PRE')) return t.replace(/\x02PRE([^>]*)>([\s\S]*?)\x03/, (_, a, c) =>
      `<pre style="background:#1e293b;color:#e2e8f0;padding:12px 16px;border-radius:8px;overflow-x:auto;font-size:13px"${a}><code>${c}</code></pre>`)
    if (/^#{1,6} /.test(t)) return t.replace(/^(#{1,6}) (.+)$/, (_, h, tx) => `<h${h.length} style="margin:.8em 0 .3em;font-weight:700">${inl(tx)}</h${h.length}>`)
    if (t.startsWith('> ')) return `<blockquote style="border-left:3px solid #94a3b8;margin:.6em 0;padding:.3em .8em;background:#f1f5f9;color:#475569">${inl(t.replace(/^> /gm, ''))}</blockquote>`
    if (/^[-*_]{3,}$/.test(t)) return '<hr style="border:none;border-top:1px solid #e2e8f0;margin:1em 0">'
    // Table
    const lines = t.split('\n')
    if (lines.length >= 2 && lines[0].includes('|') && /^\|?[\s|:-]+\|/.test(lines[1])) {
      const heads = lines[0].split('|').map(c => c.trim()).filter(Boolean)
      const body = lines.slice(2).filter(l => l.includes('|'))
      return `<table style="border-collapse:collapse;width:100%;margin:1em 0;font-size:.95em"><thead><tr>${heads.map(c => `<th style="border:1px solid #e2e8f0;padding:8px 12px;background:#f8fafc;font-weight:600;text-align:left">${inl(c)}</th>`).join('')}</tr></thead><tbody>${
        body.map((r, ri) => `<tr style="background:${ri%2?'#f9fafb':'#fff'}">${r.split('|').map(c=>c.trim()).filter(Boolean).map(c=>`<td style="border:1px solid #e2e8f0;padding:8px 12px">${inl(c)}</td>`).join('')}</tr>`).join('')
      }</tbody></table>`
    }
    if (/^[\-*+] /.test(t)) return `<ul style="padding-left:1.4em;margin:.5em 0">${t.split('\n').filter(l=>/^[\-*+] /.test(l)).map(l=>`<li>${inl(l.replace(/^[\-*+] /,''))}</li>`).join('')}</ul>`
    if (/^\d+\. /.test(t)) return `<ol style="padding-left:1.4em;margin:.5em 0">${t.split('\n').filter(l=>/^\d+\. /.test(l)).map(l=>`<li>${inl(l.replace(/^\d+\. /,''))}</li>`).join('')}</ol>`
    // Checkbox list
    if (/^- \[[ x]\] /.test(t)) return `<ul style="padding-left:1.4em;margin:.5em 0;list-style:none">${t.split('\n').filter(l=>/^- \[/.test(l)).map(l=>{
      const checked = l.startsWith('- [x] ')
      return `<li style="display:flex;gap:6px;align-items:flex-start"><span style="font-size:16px">${checked?'☑':'☐'}</span><span style="${checked?'text-decoration:line-through;color:#9ca3af':''}">${inl(l.replace(/^- \[[ x]\] /,''))}</span></li>`
    }).join('')}</ul>`
    return `<p style="margin:.6em 0;line-height:1.75">${inl(t.replace(/\n/g,'<br>'))}</p>`
  }).filter(Boolean).join('\n')
}
function inl(s) {
  return s
    .replace(/`([^`]+)`/g,'<code style="background:#f1f5f9;padding:.1em .35em;border-radius:3px;font-size:.875em;color:#be185d">$1</code>')
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g,(_,alt,url)=>`<img src="${escapeAttr(safeUrl(absUrl(url)))}" alt="${escapeAttr(alt)}" style="max-width:100%;border-radius:6px">`)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g,(_,txt,url)=>`<a href="${escapeAttr(safeUrl(absUrl(url)))}" target="_blank" rel="noopener" style="color:#2563eb;text-decoration:underline">${txt}</a>`)
    .replace(/\*\*\*(.+?)\*\*\*/g,'<strong><em>$1</em></strong>')
    .replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>')
    .replace(/\*(.+?)\*/g,'<em>$1</em>')
    .replace(/~~(.+?)~~/g,'<del style="opacity:.6">$1</del>')
    .replace(/==(.+?)==/g,'<mark style="background:#fef08a;padding:.05em .2em;border-radius:2px">$1</mark>')
}

// CSV parse helpers + formula engine live in ../utils/sheet (shared with PageViewer)

// ---------------------------------------------------------------------------
// Content preview components
// ---------------------------------------------------------------------------
function CSVPreview({ text, meta }) {
  return <div style={{ padding:12 }}><SheetView text={text} meta={meta} compact /></div>
}
// Fills its pane rather than sitting in a 300px window. Now that a preview is
// the real page — scripts, fonts, full-height sections and all — a fixed strip
// showed too little of it to judge anything.
function HTMLPreview({ content, height = '100%' }) {
  const [url, setUrl]   = useState('')
  const [err, setErr]   = useState('')

  // The preview goes through the same renderer as the published page, so what
  // the author sees here is what a visitor gets — scripts, fonts and all.
  // Parking the content behind a token is what makes that possible: a public
  // endpoint that rendered any HTML posted at it would be a reflected-XSS hole
  // on the API origin, so only an authenticated author can put content there.
  //
  // Debounced, because this runs on every keystroke in the editor.
  useEffect(() => {
    if (!content) { setUrl(''); setErr(''); return }
    let cancelled = false
    const timer = setTimeout(() => {
      api.pages.preview(content)
        .then(res => {
          if (cancelled) return
          if (res?.token) { setUrl(previewRenderUrl(res.token)); setErr('') }
          else setErr('Preview is unavailable right now.')
        })
        .catch(() => { if (!cancelled) setErr('Preview is unavailable right now.') })
    }, 400)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [content])

  if (err) return <div style={{ padding:20, fontSize:12, color:'var(--fin-warning)', textAlign:'center' }}>{err}</div>
  if (!url) return <div style={{ padding:20, fontSize:12, color:'var(--text-2)', textAlign:'center' }}>Rendering preview…</div>
  return (
    <iframe
      src={url}
      style={{ width:'100%', height, minHeight:320, border:'none', display:'block', background:'#fff' }}
      sandbox={PAGE_SANDBOX}
      title="preview"
    />
  )
}
function ContentPreview({ contentType, content, meta }) {
  if (!content) return <div style={{ color:'var(--text-2)', fontSize:13, padding:'20px', textAlign:'center' }}>No content yet.</div>
  if (contentType === 'html' || contentType === 'artifact') return <HTMLPreview content={content} />
  if (contentType === 'csv') return <CSVPreview text={content} meta={meta} />
  if (contentType === 'text') return <pre style={{ margin:0, padding:12, fontSize:13, whiteSpace:'pre-wrap', wordBreak:'break-word', lineHeight:1.6 }}>{content}</pre>
  if (contentType === 'doc') return (
    <div style={{ maxWidth:720, margin:'0 auto', padding:'24px 20px' }}>
      <Suspense fallback={<div style={{ padding:20, fontSize:12, color:'var(--text-2)', textAlign:'center' }}>Loading…</div>}>
        <BlockViewer content={content} />
      </Suspense>
    </div>
  )
  return (
    <div style={{ padding:'12px 16px', lineHeight:1.75, fontSize:14, color:'var(--text-1)', fontFamily:'-apple-system,sans-serif' }}
      dangerouslySetInnerHTML={{ __html: renderMarkdown(content) }} />
  )
}

// ---------------------------------------------------------------------------
// Slugify
// ---------------------------------------------------------------------------
function slugify(text) {
  return text.toLowerCase().trim().replace(/[^\w\s-]/g,'').replace(/[\s_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,80)||'page'
}

// ---------------------------------------------------------------------------
// Type icon helper
// ---------------------------------------------------------------------------
function TypeIcon({ type, size = 15 }) {
  const props = { size, strokeWidth: 1.75 }
  if (type === 'html')        return <FileCode2 {...props} />
  if (type === 'artifact')    return <Puzzle {...props} />
  if (type === 'database')    return <Database {...props} />
  if (type === 'csv' || type === 'spreadsheet') return <Table2 {...props} />
  if (type === 'text')        return <Type {...props} />
  if (type === 'markdown')    return <Hash {...props} />
  return <FileText {...props} />  // block document
}

// ---------------------------------------------------------------------------
// Flag emoji
// ---------------------------------------------------------------------------
function flagEmoji(code) {
  if (!code || code.length < 2) return ''
  try { return code.slice(0,2).toUpperCase().split('').map(c=>String.fromCodePoint(0x1F1E6+c.charCodeAt(0)-65)).join('') } catch { return '' }
}

// ---------------------------------------------------------------------------
// Engagement: a human time like "4m 12s", and a short read of an engagement blob.
function fmtDur(ms) {
  if (ms == null || !Number.isFinite(+ms)) return null
  const s = Math.round(+ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

// Export analytics CSV
// ---------------------------------------------------------------------------
function exportAnalyticsCSV(items, pageTitle) {
  const headers = ['Time','IP','LocationSource','GPS_Lat','GPS_Lon','GPS_Accuracy_m','GPS_City','GPS_Country','Country','CountryCode','Region','City','ZIP','Lat','Lon','ISP','Org','AS','Platform','TouchScreen','Screen','Viewport','PixelRatio','ColorDepth','Language','Timezone','Browser','ConnectionType','Downlink','Referer','PageURL','UTM_Source','UTM_Medium','UTM_Campaign','TimeOnPage_s','TotalOpen_s','ScrollDepth_pct','ReachedEnd','CopyAttempts','CopiedChars','CopiedText','PrintAttempts','TabSwitches','LastSeen']
  const fmtB = (ua) => {
    if (!ua) return ''
    const m = /iPhone|iPad/i.test(ua)?'iPhone/iPad':/Android/i.test(ua)?'Android':''
    const b = /EdgA?\/|Edg\//i.test(ua)?'Edge':/OPR\//i.test(ua)?'Opera':/SamsungBrowser/i.test(ua)?'Samsung':/Chrome/i.test(ua)?'Chrome':/Firefox/i.test(ua)?'Firefox':/Safari/i.test(ua)?'Safari':''
    return [m,b].filter(Boolean).join(' ')
  }
  // Referer, page URL and UTM values are whatever a visitor sent: csvCell
  // neutralises formula-looking text as well as quoting.
  const esc = csvCell
  const rows = items.map(v => {
    const geo=v.metadata?.geo||{}; const cli=v.metadata?.client||{}; const gps=v.metadata?.gps||{}; const loc=v.metadata?.location||{}; const e=v.engagement||{}
    return [v.viewed_at?new Date(v.viewed_at).toISOString():'',v.viewer_ip,loc.source||(gps.lat?'gps':'ip'),gps.lat,gps.lon,gps.accuracy,gps.city,gps.country,v.country,geo.country_code,geo.region||v.region,v.city,geo.zip,geo.lat,geo.lon,v.isp,geo.org,geo.as,cli.platform,cli.touch_support!=null?(cli.touch_support?'Yes':'No'):'',cli.screen_width?`${cli.screen_width}x${cli.screen_height}`:'',cli.viewport_width?`${cli.viewport_width}x${cli.viewport_height}`:'',cli.pixel_ratio,cli.color_depth,cli.language,cli.timezone||geo.timezone,fmtB(v.user_agent),cli.connection_type,cli.connection_downlink,v.referer,cli.page_url,cli.utm_source,cli.utm_medium,cli.utm_campaign,
      e.active_ms!=null?Math.round(e.active_ms/1000):'',e.total_ms!=null?Math.round(e.total_ms/1000):'',e.max_scroll,e.reached_end!=null?(e.reached_end?'Yes':'No'):'',e.copy_count,e.copy_chars,(e.copy_samples||[]).join(' | '),e.print_count,e.hidden_count,v.last_seen?new Date(v.last_seen).toISOString():''].map(esc).join(',')
  })
  const csv=[headers.join(','),...rows].join('\n')
  downloadBlob(new Blob([csv],{type:'text/csv'}), `analytics-${pageTitle||'page'}-${new Date().toISOString().slice(0,10)}.csv`)
}

// ---------------------------------------------------------------------------
// Insights
// ---------------------------------------------------------------------------
// One breakdown (devices, countries) as horizontal bars. Module level so a
// hover on the daily chart does not remount it.
function InsightBarList({ title, rows, card, head }) {
  const m = Math.max(...rows.map(r => r.views), 1)
  return (
    <div style={card}>
      <div style={head}>{title}</div>
      <div style={{ display:'flex', flexDirection:'column', gap:9 }}>
        {rows.map(r => (
          <div key={r.name} style={{ display:'grid', gridTemplateColumns:'minmax(70px,120px) 1fr auto', alignItems:'center', gap:10, fontSize:12.5 }}>
            <span style={{ color:'var(--text-1)', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{r.name}</span>
            <span style={{ height:8, background:'var(--bg-base)', borderRadius:4, overflow:'hidden' }}>
              <span style={{ display:'block', height:'100%', width:`${Math.max(2, r.views / m * 100)}%`, background:'var(--accent)', borderRadius:4 }} />
            </span>
            <span style={{ color:'var(--text-2)', fontVariantNumeric:'tabular-nums', minWidth:28, textAlign:'right' }}>{r.views.toLocaleString('en-IN')}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

// Insights over every view of a page: a few headline numbers, views per day
// for the last 30 days, and where and on what people opened it. One hue
// throughout: every chart here is a magnitude, none is an identity.
function PageInsights({ pageId, reloadKey, isMobile }) {
  const [d, setD] = useState(null)
  const [err, setErr] = useState(false)
  const [hover, setHover] = useState(null)
  useEffect(() => {
    let alive = true
    setErr(false)
    api.pages.insights(pageId).then(r => { if (alive) setD(r) }).catch(() => { if (alive) setErr(true) })
    return () => { alive = false }
  }, [pageId, reloadKey])

  if (err) return null
  if (!d) return <div style={{ marginBottom:18 }}><SkeletonList rows={2} compact label="Loading insights" /></div>
  if (!d.total) return null

  // 30 IST calendar days, oldest first, zero-filled.
  const IST = 5.5 * 3600e3
  const today = new Date(Date.now() + IST)
  const days = Array.from({ length: 30 }, (_, i) => {
    const x = new Date(today); x.setUTCDate(x.getUTCDate() - (29 - i))
    return x.toISOString().slice(0, 10)
  })
  const byDay = Object.fromEntries((d.daily || []).map(r => [r.day, r.views]))
  const vals = days.map(k => byDay[k] || 0)
  const max = Math.max(...vals, 1)
  const label = (k) => new Date(k + 'T00:00:00Z').toLocaleDateString('en-IN', { day:'numeric', month:'short', timeZone:'UTC' })
  const delta = d.last7 - d.prev7
  const top = d.countries?.find(c => c.name !== 'Unknown')

  const card = { background:'var(--card-bg)', border:'1px solid var(--border)', borderRadius:12, padding:isMobile?'12px 14px':'14px 16px' }
  const h = { fontSize:11, fontWeight:700, color:'var(--text-2)', textTransform:'uppercase', letterSpacing:'0.06em', marginBottom:10 }
  const tiles = [
    { k:'Total views', v:d.total.toLocaleString('en-IN') },
    { k:'Unique visitors', v:d.unique.toLocaleString('en-IN'), sub:'by network address' },
    { k:'Last 7 days', v:d.last7.toLocaleString('en-IN'), sub: d.prev7 || d.last7 ? `${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta)} vs previous 7 days` : 'no views yet' },
    { k:'Top country', v: top ? top.name : '—', sub: top ? `${top.views.toLocaleString('en-IN')} views` : '' },
    ...(d.engaged ? [
      { k:'Avg time on page', v: fmtDur(d.avg_active_ms) || '—', sub: d.median_active_ms != null ? `median ${fmtDur(d.median_active_ms)}` : `${d.engaged} measured` },
      { k:'Read to the end', v: `${Math.round((d.read_to_end / d.engaged) * 100)}%`, sub: `${d.read_to_end} of ${d.engaged} · avg scroll ${d.avg_scroll ?? 0}%` },
      { k:'Copy attempts', v: (d.copy_total || 0).toLocaleString('en-IN'), sub: `${d.copy_sessions || 0} visit${d.copy_sessions === 1 ? '' : 's'}` },
      { k:'Print attempts', v: (d.print_sessions || 0).toLocaleString('en-IN'), sub: 'visits that tried to print' },
    ] : []),
  ]

  return (
    <section aria-label="Page insights" style={{ marginBottom:20, display:'flex', flexDirection:'column', gap:12 }}>
      <div style={{ display:'grid', gridTemplateColumns:`repeat(${isMobile?2:4},1fr)`, gap:10 }}>
        {tiles.map(t => (
          <div key={t.k} style={card}>
            <div style={{ fontSize:11, color:'var(--text-2)', fontWeight:600 }}>{t.k}</div>
            <div style={{ fontSize:22, fontWeight:800, color:'var(--text-1)', marginTop:4, fontVariantNumeric:'tabular-nums', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{t.v}</div>
            {t.sub && <div style={{ fontSize:11, color:'var(--text-3)', marginTop:2 }}>{t.sub}</div>}
          </div>
        ))}
      </div>

      <div style={card}>
        <div style={{ ...h, display:'flex', justifyContent:'space-between' }}>
          <span>Views per day · last 30 days (IST)</span>
          <span aria-live="polite" style={{ textTransform:'none', letterSpacing:0, color:'var(--text-1)', fontWeight:600 }}>
            {hover != null ? `${label(days[hover])}: ${vals[hover]} view${vals[hover] === 1 ? '' : 's'}` : ''}
          </span>
        </div>
        <div style={{ position:'relative', height:120, display:'flex', alignItems:'flex-end', gap:2, borderBottom:'1px solid var(--border)' }}
          onMouseLeave={() => setHover(null)}>
          {[0.5, 1].map(f => (
            <div key={f} aria-hidden="true" style={{ position:'absolute', left:0, right:0, bottom:`${f * 100}%`, borderTop:'1px dashed var(--border)', opacity:0.6 }} />
          ))}
          <span aria-hidden="true" style={{ position:'absolute', right:0, top:-2, fontSize:10, color:'var(--text-3)', background:'var(--card-bg)', paddingLeft:4 }}>{max}</span>
          {vals.map((v, i) => (
            <button key={days[i]} type="button" aria-label={`${label(days[i])}: ${v} view${v === 1 ? '' : 's'}`}
              onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} onBlur={() => setHover(null)}
              style={{ all:'unset', flex:1, height:'100%', display:'flex', alignItems:'flex-end', cursor:'default', position:'relative' }}>
              <span style={{ display:'block', width:'100%', height: v ? `${Math.max(3, v / max * 100)}%` : 2, background: v ? 'var(--accent)' : 'var(--border)', borderRadius:'4px 4px 0 0', opacity: hover == null || hover === i ? 1 : 0.45, transition:'opacity .12s' }} />
            </button>
          ))}
        </div>
        <div style={{ display:'flex', justifyContent:'space-between', fontSize:10.5, color:'var(--text-3)', marginTop:5 }}>
          <span>{label(days[0])}</span><span>{label(days[15])}</span><span>Today</span>
        </div>
      </div>

      <div style={{ display:'grid', gridTemplateColumns:isMobile?'1fr':'1fr 1fr', gap:10 }}>
        <InsightBarList title="Devices" rows={d.devices || []} card={card} head={h} />
        <InsightBarList title="Countries" rows={d.countries || []} card={card} head={h} />
      </div>
      {d.sections?.length > 0 && <SectionHeatmap sections={d.sections} card={card} head={h} />}
    </section>
  )
}

// Which parts of the page were actually read, by total time spent on each
// heading's section (summed across every visit). The id is the heading slug.
function deslug(id) {
  const t = String(id || '').replace(/^h-/, '').replace(/-\d+$/, '').replace(/-/g, ' ').trim()
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : 'Section'
}
function SectionHeatmap({ sections, card, head }) {
  const max = Math.max(...sections.map(s => s.ms), 1)
  const fmt = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` }
  return (
    <div style={{ ...card, marginTop: 10 }}>
      <div style={head}>Most-read sections</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {sections.slice(0, 10).map(sec => (
          <div key={sec.id} style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: '2px 10px', alignItems: 'center' }}>
            <span style={{ fontSize: 13, color: 'var(--text-1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{deslug(sec.id)}</span>
            <span style={{ fontSize: 12, color: 'var(--text-2)', fontVariantNumeric: 'tabular-nums' }}>{fmt(sec.ms)}</span>
            <span style={{ gridColumn: '1/-1', height: 6, borderRadius: 99, background: 'var(--border)', overflow: 'hidden' }}>
              <span style={{ display: 'block', height: '100%', width: `${(sec.ms / max) * 100}%`, borderRadius: 99, background: 'var(--accent)' }} />
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

// People who read the page, grouped across their repeat visits — the heart of
// visitor intelligence. "Reading now" is anyone active in the last ~90s.
function VisitorIntel({ page, isMobile }) {
  const [state, setState] = useState({ loading: true, items: [], total: 0, live: 0, error: '' })
  const [open, setOpen] = useState(null)
  const load = useStableCallback(() => {
    api.pages.visitors(page.id, { limit: 200 })
      .then(r => setState({ loading: false, items: r?.items || [], total: r?.total || 0, live: r?.live || 0, error: '' }))
      .catch(e => setState(s => ({ ...s, loading: false, error: e?.message || 'Could not load visitors' })))
  })
  useEffect(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t) }, [load])

  const fmtDurS = (ms) => { if (!ms) return '0s'; const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s/60)}m ${String(s%60).padStart(2,'0')}s` : `${Math.floor(s/3600)}h ${String(Math.floor(s%3600/60)).padStart(2,'0')}m` }
  const ago = (iso) => { const t=new Date(iso).getTime(); if(!Number.isFinite(t)) return ''; const s=Math.max(0,(Date.now()-t)/1000); if(s<60) return 'just now'; if(s<3600) return `${Math.floor(s/60)} min ago`; if(s<86400) return `${Math.floor(s/3600)} h ago`; return `${Math.floor(s/86400)} days ago` }
  const browser = (ua) => { if(!ua) return ''; const b=/Edg\//i.test(ua)?'Edge':/OPR\//i.test(ua)?'Opera':/Chrome/i.test(ua)?'Chrome':/Firefox/i.test(ua)?'Firefox':/Safari/i.test(ua)?'Safari':''; const o=/iPhone|iPad/i.test(ua)?'iOS':/Android/i.test(ua)?'Android':/Mac OS X/i.test(ua)?'Mac':/Windows/i.test(ua)?'Windows':''; return [b,o].filter(Boolean).join(' · ') }
  const card = { background:'var(--card-bg)', border:'1px solid var(--border)', borderRadius:12, padding:'12px 14px' }

  if (state.loading) return <SkeletonList rows={5} label="Loading visitors" />
  if (state.error) return <div style={{ color:'var(--fin-negative)', fontSize:13, padding:'20px 0' }}>{state.error}</div>
  if (!state.items.length) return <div style={{ color:'var(--text-2)', fontSize:14, padding:'60px 0', textAlign:'center' }}><div style={{ fontSize:40, marginBottom:12 }}>🧭</div>No visitors with engagement yet.<div style={{ fontSize:12, marginTop:6 }}>Open the shared link in another browser to see it fill in.</div></div>

  return (
    <div style={{ display:'flex', flexDirection:'column', gap:10 }}>
      <style>{`@keyframes pulse{0%{box-shadow:0 0 0 0 color-mix(in srgb,currentColor 55%,transparent)}70%{box-shadow:0 0 0 7px transparent}100%{box-shadow:0 0 0 0 transparent}}`}</style>
      {state.live > 0 && (
        <div style={{ display:'flex', alignItems:'center', gap:8, padding:'8px 12px', borderRadius:10, background:'var(--fin-pos-bg)', border:'1px solid var(--fin-pos-border)', color:'var(--fin-positive)', fontSize:13, fontWeight:600 }}>
          <span style={{ width:8, height:8, borderRadius:99, background:'currentColor', boxShadow:'0 0 0 0 currentColor', animation:'pulse 1.5s infinite' }} />
          {state.live} reading right now
        </div>
      )}
      <div style={{ fontSize:12, color:'var(--text-2)' }}><strong>{state.total}</strong> visitor{state.total===1?'':'s'} · grouped across repeat visits</div>
      {state.items.map((v, i) => {
        const place = [v.city, v.country].filter(Boolean).join(', ') || v.ip || 'Unknown'
        const key = v.ip + i
        const isOpen = open === key
        return (
          <div key={key} style={card}>
            <button type="button" onClick={() => setOpen(isOpen ? null : key)} style={{ all:'unset', cursor:'pointer', display:'flex', gap:10, alignItems:'flex-start', width:'100%' }}>
              <div style={{ width:34, height:34, borderRadius:99, flexShrink:0, display:'grid', placeItems:'center', fontSize:17, background:'var(--bg-base)', border:'1px solid var(--border)' }}>{v.country ? flagEmoji(v.country) : '👤'}</div>
              <div style={{ flex:1, minWidth:0 }}>
                <div style={{ display:'flex', alignItems:'center', gap:6, flexWrap:'wrap' }}>
                  <span style={{ fontSize:14, fontWeight:600, color:'var(--text-1)' }}>{place}</span>
                  {v.live && <span style={{ fontSize:10, fontWeight:700, color:'var(--fin-positive)', background:'var(--fin-pos-bg)', border:'1px solid var(--fin-pos-border)', borderRadius:99, padding:'1px 7px' }}>● LIVE</span>}
                  {v.reached_end && <span style={{ fontSize:10, fontWeight:700, color:'var(--accent)', background:'var(--accent-dim)', borderRadius:99, padding:'1px 7px' }}>Read to end</span>}
                  {v.copies > 0 && <span style={{ fontSize:10, fontWeight:700, color:'var(--fin-warning)', background:'var(--fin-warn-bg)', borderRadius:99, padding:'1px 7px' }}>Copied ×{v.copies}</span>}
                </div>
                <div style={{ fontSize:12, color:'var(--text-2)', marginTop:3, display:'flex', gap:'2px 12px', flexWrap:'wrap' }}>
                  <span>⏱ {fmtDurS(v.active_ms)} read</span>
                  <span>📖 {v.max_scroll}% scrolled</span>
                  <span>🔁 {v.visits} visit{v.visits===1?'':'s'}</span>
                  <span>{browser(v.user_agent)}</span>
                  <span>{ago(v.last_at)}</span>
                </div>
              </div>
              <span style={{ color:'var(--text-3)', fontSize:12, flexShrink:0 }}>{isOpen ? '▲' : '▼'}</span>
            </button>
            {isOpen && (
              <div style={{ marginTop:10, paddingTop:10, borderTop:'1px solid var(--border)' }}>
                <DetailGrid geo={v.location?.source==='gps' ? {} : (v.client?.geo || {})} cli={v.client || {}}
                  v={{ viewer_ip:v.ip, isp:v.isp, country:v.country, city:v.city, region:v.region, user_agent:v.user_agent, referer:v.referer, viewed_at:v.last_at, metadata:{ client:v.client, location:v.location, gps:v.location?.source==='gps'?v.location:null } }} isMobile={isMobile} />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Detail grid
// ---------------------------------------------------------------------------
// The engagement a reader's browser reported back (time on page, how far they
// read, copy / print attempts). Only rows with a value are shown.
function engRows(v) {
  const e = v.engagement
  if (!e || typeof e !== 'object') return []
  const copied = (e.copy_samples || []).join('\n— ')
  return [
    {section:'Engagement',label:'Time on page',value:fmtDur(e.active_ms)},
    {section:'Engagement',label:'Total open',value:fmtDur(e.total_ms)},
    {section:'Engagement',label:'Scroll depth',value:e.max_scroll!=null?`${e.max_scroll}%`:null},
    {section:'Engagement',label:'Read to end',value:e.reached_end!=null?(e.reached_end?'Yes':'No'):null},
    {section:'Engagement',label:'Copy attempts',value:e.copy_count?String(e.copy_count):null},
    {section:'Engagement',label:'Characters copied',value:e.copy_chars?e.copy_chars.toLocaleString('en-IN'):null},
    {section:'Engagement',label:'Copied text',value:copied?`— ${copied}`:null},
    {section:'Engagement',label:'Print attempts',value:e.print_count?String(e.print_count):null},
    {section:'Engagement',label:'Tab switches',value:e.hidden_count?String(e.hidden_count):null},
    {section:'Engagement',label:'Last seen',value:v.last_seen?formatIst(v.last_seen):null},
  ]
}

function DetailGrid({ geo, cli, v, isMobile }) {
  const gps = v.metadata?.gps || null
  const loc = v.metadata?.location || null
  const mapLat = gps?.lat ?? geo.lat
  const mapLon = gps?.lon ?? geo.lon
  const rows = [
    {section:'Network',label:'IP Address',value:v.viewer_ip},{section:'Network',label:'ISP',value:v.isp},{section:'Network',label:'Organisation',value:geo.org},{section:'Network',label:'AS Number',value:geo.as},{section:'Network',label:'Connection Type',value:cli.connection_type},{section:'Network',label:'Downlink',value:cli.connection_downlink!=null?`${cli.connection_downlink} Mbps`:null},
    // Resolved location — tells you whether this came from precise GPS or IP
    {section:'Location',label:'Source',value:loc?.source?(loc.source==='gps'?'🛰️ GPS (precise)':loc.source==='ip'?'🌐 IP (approximate)':loc.source):(gps?'🛰️ GPS (precise)':'🌐 IP (approximate)')},
    ...(gps?[
      {section:'Location',label:'GPS Latitude',value:gps.lat!=null?String(gps.lat):null},
      {section:'Location',label:'GPS Longitude',value:gps.lon!=null?String(gps.lon):null},
      {section:'Location',label:'GPS Accuracy',value:gps.accuracy!=null?`±${Math.round(gps.accuracy)} m`:null},
      {section:'Location',label:'City',value:gps.city||loc?.city},
      {section:'Location',label:'Region',value:gps.region||loc?.region},
      {section:'Location',label:'Country',value:gps.country?`${flagEmoji(gps.country_code||gps.country)} ${gps.country}`:null},
      {section:'Location',label:'ZIP',value:gps.zip},
      {section:'Location',label:'Address',value:gps.display_name},
    ]:[]),
    {section:'Location (IP)',label:'Country',value:geo.country?`${flagEmoji(geo.country_code||geo.country)} ${geo.country}`:null},{section:'Location (IP)',label:'Country Code',value:geo.country_code},{section:'Location (IP)',label:'Region',value:geo.region},{section:'Location (IP)',label:'City',value:geo.city},{section:'Location (IP)',label:'ZIP',value:geo.zip},{section:'Location (IP)',label:'Latitude',value:geo.lat!=null?String(geo.lat):null},{section:'Location (IP)',label:'Longitude',value:geo.lon!=null?String(geo.lon):null},{section:'Location (IP)',label:'Timezone',value:geo.timezone},
    {section:'Device',label:'Platform',value:cli.platform},{section:'Device',label:'Touch Screen',value:cli.touch_support!=null?(cli.touch_support?'Yes':'No'):null},{section:'Device',label:'Screen',value:cli.screen_width?`${cli.screen_width}×${cli.screen_height}`:null},{section:'Device',label:'Viewport',value:cli.viewport_width?`${cli.viewport_width}×${cli.viewport_height}`:null},{section:'Device',label:'Pixel Ratio',value:cli.pixel_ratio!=null?`${cli.pixel_ratio}x`:null},{section:'Device',label:'Color Depth',value:cli.color_depth!=null?`${cli.color_depth}-bit`:null},{section:'Device',label:'Language',value:cli.language},{section:'Device',label:'All Languages',value:cli.languages?.join(', ')},{section:'Device',label:'Browser TZ',value:cli.timezone},{section:'Device',label:'Cookies',value:cli.cookie_enabled!=null?(cli.cookie_enabled?'Yes':'No'):null},{section:'Device',label:'User Agent',value:v.user_agent},
    {section:'Visit',label:'Time',value:v.viewed_at?formatIst(v.viewed_at):null},{section:'Visit',label:'Page URL',value:cli.page_url},{section:'Visit',label:'Referer',value:v.referer},{section:'Visit',label:'UTM Source',value:cli.utm_source},{section:'Visit',label:'UTM Medium',value:cli.utm_medium},{section:'Visit',label:'UTM Campaign',value:cli.utm_campaign},
    ...engRows(v),
  ].filter(r=>r.value)
  const sections=[...new Set(rows.map(r=>r.section))]
  return (
    <div style={{ display:'grid', gridTemplateColumns:isMobile?'1fr':'repeat(auto-fit,minmax(240px,1fr))', gap:16 }}>
      {sections.map(sec=>(
        <div key={sec}>
          <div style={{ fontSize:10, fontWeight:700, textTransform:'uppercase', letterSpacing:'0.08em', color:'var(--accent)', marginBottom:8 }}>{sec}</div>
          {rows.filter(r=>r.section===sec).map(r=>(
            <div key={r.label} style={{ display:'flex', justifyContent:'space-between', gap:8, padding:'3px 0', borderBottom:'1px solid var(--border)', fontSize:12 }}>
              <span style={{ color:'var(--text-2)', whiteSpace:'nowrap', flexShrink:0 }}>{r.label}</span>
              <span style={{ color:'var(--text-1)', fontFamily:r.label==='User Agent'||r.label==='IP Address'?'monospace':'inherit', fontSize:r.label==='User Agent'?10:12, textAlign:'right', wordBreak:'break-all', whiteSpace:r.label==='Copied text'?'pre-wrap':'normal', maxWidth:r.label==='Copied text'?260:undefined }}>{r.value}</span>
            </div>
          ))}
        </div>
      ))}
      {mapLat&&mapLon&&(
        <div>
          <div style={{ fontSize:10, fontWeight:700, textTransform:'uppercase', letterSpacing:'0.08em', color:'var(--accent)', marginBottom:8 }}>Map {gps?'(GPS — precise)':'(IP — approximate)'}</div>
          <div style={{ fontSize:11, color:'var(--text-2)', marginBottom:6, wordBreak:'break-all', fontFamily:'monospace' }}>{`https://www.openstreetmap.org/?mlat=${mapLat}&mlon=${mapLon}&zoom=${gps?16:14}`}</div>
          <a href={`https://www.openstreetmap.org/?mlat=${mapLat}&mlon=${mapLon}&zoom=${gps?16:14}`} target="_blank" rel="noopener noreferrer"
            style={{ display:'inline-block', fontSize:12, color:'var(--accent)', textDecoration:'none', border:'1px solid var(--border)', borderRadius:6, padding:'5px 10px' }}>
            📍 {Number(mapLat).toFixed(4)}, {Number(mapLon).toFixed(4)} — Open in map ↗
          </a>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Analytics Drawer
// ---------------------------------------------------------------------------
export function AnalyticsDrawer({ page, onClose }) {
  const confirm = useConfirm()
  const isMobile = useIsMobile()
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [limit, setLimit] = useState(100)
  const [expandedRow, setExpandedRow] = useState(null)
  const [deletingId, setDeletingId] = useState(null)
  const [selected, setSelected] = useState(new Set())
  const [bulkDeleting, setBulkDeleting] = useState(false)
  // filters
  const [filterCountry, setFilterCountry] = useState('')
  const [filterDevice, setFilterDevice] = useState('')
  const [filterDateFrom, setFilterDateFrom] = useState('')
  const [filterDateTo, setFilterDateTo] = useState('')
  const [filterSearch, setFilterSearch] = useState('')

  const fmtBrowser = (ua) => {
    if (!ua) return '—'
    const m=/iPhone|iPad/i.test(ua)?'iPhone/iPad':/Android/i.test(ua)?'Android':''
    const b=/EdgA?\/|Edg\//i.test(ua)?'Edge':/OPR\//i.test(ua)?'Opera':/SamsungBrowser/i.test(ua)?'Samsung':/Chrome/i.test(ua)?'Chrome':/Firefox/i.test(ua)?'Firefox':/Safari/i.test(ua)?'Safari':''
    return [m,b].filter(Boolean).join(' · ')||ua.slice(0,28)
  }
  const fmtRef = (ref) => { if (!ref) return '—'; try { return new URL(ref).hostname } catch { return ref.slice(0,30) } }

  const [insightsKey, setInsightsKey] = useState(0)
  const [intelTab, setIntelTab] = useState('people')
  const reload = () => {
    if (!page) return
    setInsightsKey(k => k + 1)
    setLoading(true)
    api.pages.analytics(page.id, {limit, offset:0})
      .then(d=>{ setData(d); setSelected(new Set()) }).catch(()=>setData({items:[],total:0})).finally(()=>setLoading(false))
  }

  const handleDeleteView = async (e, viewId) => {
    e.stopPropagation()
    if (!(await confirm({
      title: 'Delete view record',
      message: 'Delete this view record? This cannot be undone.',
      confirmLabel: 'Delete',
    }))) return
    setDeletingId(viewId)
    try {
      await api.pages.deleteView(page.id, viewId)
      setData(prev=>({...prev,total:prev.total-1,items:prev.items.filter(v=>v.id!==viewId)}))
      setSelected(prev=>{ const n=new Set(prev); n.delete(viewId); return n })
      if (expandedRow===viewId) setExpandedRow(null)
    } catch {} finally { setDeletingId(null) }
  }

  const handleBulkDelete = async () => {
    if (!selected.size) return
    if (!(await confirm({
      title: 'Delete view records',
      message: `Delete ${selected.size} selected view record${selected.size>1?'s':''}? This cannot be undone.`,
      confirmLabel: 'Delete',
    }))) return
    setBulkDeleting(true)
    const ids=[...selected]
    try {
      await Promise.all(ids.map(id=>api.pages.deleteView(page.id, id)))
      setData(prev=>({...prev,total:prev.total-ids.length,items:prev.items.filter(v=>!ids.includes(v.id))}))
      setSelected(new Set())
    } catch {} finally { setBulkDeleting(false) }
  }

  useEffect(() => { reload() }, [page?.id, limit])

  // client-side filtering
  const filtered = (data?.items||[]).filter(v => {
    const geo=v.metadata?.geo||{}; const cli=v.metadata?.client||{}
    if (filterCountry && (geo.country_code||v.country||'').toLowerCase() !== filterCountry.toLowerCase()) return false
    if (filterDevice==='mobile' && cli.touch_support!==true) return false
    if (filterDevice==='desktop' && cli.touch_support!==false) return false
    if (filterDateFrom && new Date(v.viewed_at)<new Date(filterDateFrom)) return false
    if (filterDateTo && new Date(v.viewed_at)>new Date(filterDateTo+'T23:59:59')) return false
    if (filterSearch) {
      const q=filterSearch.toLowerCase()
      if (![v.viewer_ip,v.country,v.city,v.isp,v.referer,fmtBrowser(v.user_agent)].some(s=>s?.toLowerCase().includes(q))) return false
    }
    return true
  })

  const allCountries = [...new Set((data?.items||[]).map(v=>(v.metadata?.geo?.country_code||v.country)).filter(Boolean))].sort()
  const allSelected = filtered.length>0 && filtered.every(v=>selected.has(v.id))
  const toggleAll = () => {
    if (allSelected) setSelected(prev=>{ const n=new Set(prev); filtered.forEach(v=>n.delete(v.id)); return n })
    else setSelected(prev=>{ const n=new Set(prev); filtered.forEach(v=>n.add(v.id)); return n })
  }

  const hasFilters = filterCountry||filterDevice||filterDateFrom||filterDateTo||filterSearch
  const clearFilters = () => { setFilterCountry(''); setFilterDevice(''); setFilterDateFrom(''); setFilterDateTo(''); setFilterSearch('') }

  if (!page) return null
  const cols=['','Time','IP Address','Location','ISP / Network','Device','Browser','Screen','Timezone','Language','Referer','']

  const inputStyle = { background:'var(--card-bg)', border:'1px solid var(--border)', borderRadius:7, padding:'5px 10px', fontSize:12, color:'var(--text-1)', outline:'none' }

  return (
    <Overlay>
    <div style={{ position:'fixed', inset:0, zIndex:1000, background:'rgba(0,0,0,0.5)', display:'flex', justifyContent:'flex-end' }} onClick={onClose}>
      <div style={{ width:isMobile?'100vw':'96vw', maxWidth:1300, height:'100%', background:'var(--bg-base)', overflowY:'auto', boxShadow:'-4px 0 40px rgba(0,0,0,0.25)', display:'flex', flexDirection:'column' }} onClick={e=>e.stopPropagation()}>

        {/* Header */}
        <div style={{ padding:isMobile?'16px':'20px 24px', borderBottom:'1px solid var(--border)', display:'flex', alignItems:'flex-start', justifyContent:'space-between', gap:12, flexShrink:0 }}>
          <div>
            <div style={{ fontSize:isMobile?15:17, fontWeight:700 }}>Viewer Analytics</div>
            <div style={{ fontSize:13, color:'var(--text-2)' }}>{page.title}</div>
            <a href={`/p/${page.slug}`} target="_blank" rel="noopener noreferrer" style={{ fontSize:12, color:'var(--accent)', fontFamily:'monospace', textDecoration:'none' }}>/p/{page.slug}</a>
          </div>
          <div style={{ display:'flex', gap:6, alignItems:'center', flexShrink:0 }}>
            <button onClick={reload} style={{ ...btnSecondary, fontSize:11, padding:'5px 10px', display:'inline-flex', alignItems:'center', gap:5, borderRadius:8 }}>
              <RefreshCw size={12} strokeWidth={2} /> Refresh
            </button>
            {data?.items?.length>0 && (
              <button onClick={()=>exportAnalyticsCSV(filtered.length?filtered:data.items, page.title)} style={{ ...btnSecondary, fontSize:11, padding:'5px 10px', display:'inline-flex', alignItems:'center', gap:5, borderRadius:8 }}>
                <Download size={12} strokeWidth={2} /> Export CSV
              </button>
            )}
            <button aria-label="Close" onClick={onClose} style={{ ...btnGhost, padding:'6px 8px', borderRadius:8, display:'inline-flex', alignItems:'center', color:'var(--text-3)' }}>
              <X size={16} strokeWidth={2} />
            </button>
          </div>
        </div>

        {/* Stats bar — only alongside the raw Visits list */}
        {data && intelTab==='visits' && (
          <div style={{ padding:isMobile?'12px 16px':'14px 24px', borderBottom:'1px solid var(--border)', display:'flex', gap:isMobile?16:28, flexWrap:'wrap', flexShrink:0, background:'var(--card-bg)', overflowX:'auto' }}>
            <Stat label="Total Views" value={data.total} />
            <Stat label="Filtered" value={filtered.length} />
            <Stat label="Unique IPs" value={new Set(filtered.map(v=>v.viewer_ip).filter(Boolean)).size} />
            <Stat label="Countries" value={new Set(filtered.map(v=>v.country).filter(Boolean)).size} />
            {!isMobile&&<Stat label="Timezones" value={new Set(filtered.map(v=>v.metadata?.client?.timezone).filter(Boolean)).size} />}
            <Stat label="Mobile" value={filtered.filter(v=>v.metadata?.client?.touch_support===true).length} />
            <Stat label="Desktop" value={filtered.filter(v=>v.metadata?.client?.touch_support===false).length} />
          </div>
        )}

        {/* Filters row — only for the Visits tab */}
        {intelTab==='visits' && data?.items?.length>0 && (
          <div style={{ padding:'10px 24px', borderBottom:'1px solid var(--border)', display:'flex', gap:8, flexWrap:'wrap', alignItems:'center', flexShrink:0, background:'var(--bg-base)' }}>
            <input placeholder="Search IP, location, ISP…" value={filterSearch} onChange={e=>setFilterSearch(e.target.value)} style={{ ...inputStyle, width:200 }} />
            <select value={filterCountry} onChange={e=>setFilterCountry(e.target.value)} style={inputStyle}>
              <option value="">All countries</option>
              {allCountries.map(c=><option key={c} value={c}>{flagEmoji(c)} {c}</option>)}
            </select>
            <select value={filterDevice} onChange={e=>setFilterDevice(e.target.value)} style={inputStyle}>
              <option value="">All devices</option>
              <option value="desktop">🖥 Desktop</option>
              <option value="mobile">📱 Mobile</option>
            </select>
            <input type="date" value={filterDateFrom} onChange={e=>setFilterDateFrom(e.target.value)} style={inputStyle} title="From date" />
            <input type="date" value={filterDateTo} onChange={e=>setFilterDateTo(e.target.value)} style={inputStyle} title="To date" />
            {hasFilters && <button onClick={clearFilters} style={{ ...btnGhost, fontSize:11, padding:'5px 10px', color:'var(--text-2)', display:'inline-flex', alignItems:'center', gap:4, borderRadius:7 }}><X size={11} /> Clear</button>}
            {selected.size>0 && (
              <div style={{ marginLeft:'auto', display:'flex', gap:8, alignItems:'center' }}>
                <span style={{ fontSize:12, color:'var(--text-2)', fontWeight:600 }}>{selected.size} selected</span>
                <button onClick={handleBulkDelete} disabled={bulkDeleting} style={{ background:'var(--fin-neg-bg)', color:'var(--fin-negative)', border:'1px solid var(--fin-neg-border)', borderRadius:7, padding:'5px 12px', fontSize:12, fontWeight:600, cursor:'pointer', display:'inline-flex', alignItems:'center', gap:5 }}>
                  <Trash2 size={12} strokeWidth={2} />{bulkDeleting?'Deleting…':'Delete selected'}
                </button>
              </div>
            )}
          </div>
        )}

        {/* People · Overview · Visits */}
        <div style={{ display:'flex', gap:4, padding:isMobile?'10px 16px 0':'10px 24px 0', flexShrink:0 }}>
          {[['people','👥 People'],['overview','📊 Overview'],['visits','📜 Visits']].map(([k,label])=>(
            <button key={k} type="button" onClick={()=>setIntelTab(k)}
              style={{ fontSize:13, fontWeight:600, padding:'7px 13px', borderRadius:9, cursor:'pointer', border:'1px solid '+(intelTab===k?'var(--accent)':'transparent'), background:intelTab===k?'var(--accent-dim)':'transparent', color:intelTab===k?'var(--accent)':'var(--text-2)' }}>{label}</button>
          ))}
        </div>
        <div style={{ flex:1, overflow:'auto', padding:isMobile?'12px 16px':'16px 24px',
          paddingBottom:isMobile?'calc(130px + env(safe-area-inset-bottom))':'16px' }}>
          {intelTab==='people' && <VisitorIntel page={page} isMobile={isMobile} />}
          {intelTab==='overview' && <PageInsights pageId={page.id} reloadKey={insightsKey} isMobile={isMobile} />}
          {intelTab==='visits' && (loading ? (
            <SkeletonList rows={6} label="Loading views" />
          ) : !data?.items?.length ? (
            <div style={{ color:'var(--text-2)', fontSize:14, padding:'60px 0', textAlign:'center' }}>
              <div style={{ fontSize:40, marginBottom:12 }}>👁</div>No views yet.
            </div>
          ) : (
            <>
              <div style={{ fontSize:12, color:'var(--text-2)', marginBottom:12 }}>
                Showing <strong>{filtered.length}</strong> of <strong>{data.total}</strong> views
                {hasFilters&&<span style={{ color:'var(--accent)' }}> (filtered)</span>}
                {' '}&mdash; <span style={{ color:'var(--accent)' }}>click row for full detail</span>
              </div>
              {filtered.length===0 ? (
                <div style={{ color:'var(--text-2)', fontSize:13, padding:'40px 0', textAlign:'center' }}>No results match your filters.</div>
              ) : isMobile ? (
                <div style={{ display:'flex', flexDirection:'column', gap:8 }}>
                  {filtered.map(v=>{
                    const geo=v.metadata?.geo||{}; const cli=v.metadata?.client||{}; const exp=expandedRow===v.id; const sel=selected.has(v.id)
                    return (
                      <div key={v.id} style={{ background:'var(--card-bg)', border:`1px solid ${exp?'var(--accent)':sel?'var(--accent-soft)':'var(--border)'}`, borderRadius:10, overflow:'hidden' }}>
                        <div onClick={()=>setExpandedRow(exp?null:v.id)} style={{ padding:'12px 14px', cursor:'pointer', display:'flex', justifyContent:'space-between', alignItems:'flex-start' }}>
                          <div style={{ display:'flex', gap:8, alignItems:'flex-start' }}>
                            <input type="checkbox" checked={sel} onClick={e=>e.stopPropagation()} onChange={()=>setSelected(prev=>{ const n=new Set(prev); sel?n.delete(v.id):n.add(v.id); return n })} style={{ marginTop:2 }} />
                            <div>
                              <div style={{ fontSize:12, fontWeight:600 }}>{v.country?<>{flagEmoji(geo.country_code||v.country)} {v.city||v.country}</>:v.viewer_ip||'—'}</div>
                              <div style={{ fontSize:11, color:'var(--text-2)', marginTop:2 }}>{new Date(v.viewed_at).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})}</div>
                              <div style={{ fontSize:11, color:'var(--text-2)' }}>{cli.touch_support===true?'📱 ':cli.touch_support===false?'🖥️ ':''}{fmtBrowser(v.user_agent)}</div>
                            </div>
                          </div>
                          <div style={{ display:'flex', gap:6, alignItems:'center' }}>
                            <button onClick={e=>handleDeleteView(e,v.id)} disabled={deletingId===v.id} style={{ background:'var(--fin-neg-bg)', color:'var(--fin-negative)', border:'1px solid var(--fin-neg-border)', borderRadius:6, padding:'3px 8px', fontSize:11, fontWeight:600, cursor:'pointer' }}>{deletingId===v.id?'…':'Del'}</button>
                            <span style={{ color:'var(--text-2)', fontSize:14 }}>{exp?'▲':'▼'}</span>
                          </div>
                        </div>
                        {exp&&<div style={{ padding:'12px 14px', borderTop:'1px solid var(--border)' }}><DetailGrid geo={geo} cli={cli} v={v} isMobile={true} /></div>}
                      </div>
                    )
                  })}
                </div>
              ) : (
                <div style={{ overflowX:'auto' }}>
                  <table style={{ width:'100%', borderCollapse:'collapse', fontSize:12 }}>
                    <thead>
                      <tr style={{ borderBottom:'2px solid var(--border)', background:'var(--card-bg)', position:'sticky', top:0, zIndex:2 }}>
                        <th style={{ padding:'9px 12px' }}>
                          <input type="checkbox" checked={allSelected} onChange={toggleAll} title="Select all visible" />
                        </th>
                        {cols.slice(1).map(h=><th key={h} style={{ padding:'9px 12px', textAlign:'left', color:'var(--text-2)', fontWeight:700, whiteSpace:'nowrap', fontSize:10, textTransform:'uppercase', letterSpacing:'0.06em' }}>{h}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.map((v,i)=>{
                        const geo=v.metadata?.geo||{}; const cli=v.metadata?.client||{}; const exp=expandedRow===v.id; const sel=selected.has(v.id)
                        return [
                          <tr key={v.id} onClick={()=>setExpandedRow(exp?null:v.id)} style={{ borderBottom:exp?'none':'1px solid var(--border)', background:sel?'var(--accent-dim)':exp?'var(--card-bg)':i%2?'var(--card-bg)':'var(--bg-base)', cursor:'pointer' }}>
                            <td style={{ padding:'9px 12px' }} onClick={e=>e.stopPropagation()}>
                              <input type="checkbox" checked={sel} onChange={()=>setSelected(prev=>{ const n=new Set(prev); sel?n.delete(v.id):n.add(v.id); return n })} />
                            </td>
                            <td style={{ padding:'9px 12px', whiteSpace:'nowrap', color:'var(--text-2)', fontSize:11 }}>{new Date(v.viewed_at).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})}</td>
                            <td style={{ padding:'9px 12px', fontFamily:'monospace', fontSize:11 }}>{v.viewer_ip||'—'}</td>
                            <td style={{ padding:'9px 12px', whiteSpace:'nowrap' }}>{v.country?<>{flagEmoji(geo.country_code||v.country)} {v.city?`${v.city}, `:''}{geo.country_code||v.country}</>:'—'}</td>
                            <td style={{ padding:'9px 12px', maxWidth:130, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', color:'var(--text-2)', fontSize:11 }} title={v.isp}>{v.isp||'—'}</td>
                            <td style={{ padding:'9px 12px', whiteSpace:'nowrap' }}>{cli.touch_support===true?'📱 ':cli.touch_support===false?'🖥️ ':''}{cli.platform||'—'}</td>
                            <td style={{ padding:'9px 12px', whiteSpace:'nowrap' }} title={v.user_agent}>{fmtBrowser(v.user_agent)}</td>
                            <td style={{ padding:'9px 12px', whiteSpace:'nowrap', color:'var(--text-2)', fontSize:11 }}>{cli.screen_width?`${cli.screen_width}×${cli.screen_height}`:''}{cli.pixel_ratio>1?<span style={{ color:'var(--accent)', fontSize:10 }}> @{cli.pixel_ratio}x</span>:''}</td>
                            <td style={{ padding:'9px 12px', whiteSpace:'nowrap', color:'var(--text-2)', fontSize:11, maxWidth:120, overflow:'hidden', textOverflow:'ellipsis' }}>{cli.timezone||geo.timezone||'—'}</td>
                            <td style={{ padding:'9px 12px', whiteSpace:'nowrap' }}>{cli.language||'—'}</td>
                            <td style={{ padding:'9px 12px', maxWidth:120, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', color:'var(--text-2)', fontSize:11 }} title={v.referer}>{fmtRef(v.referer)}</td>
                            <td style={{ padding:'9px 8px' }} onClick={e=>e.stopPropagation()}>
                              <button onClick={e=>handleDeleteView(e,v.id)} disabled={deletingId===v.id} style={{ background:'var(--fin-neg-bg)', color:'var(--fin-negative)', border:'1px solid var(--fin-neg-border)', borderRadius:6, padding:'3px 8px', fontSize:11, fontWeight:600, cursor:'pointer' }}>{deletingId===v.id?'…':'Delete'}</button>
                            </td>
                          </tr>,
                          exp&&<tr key={`${v.id}-exp`} style={{ background:'var(--card-bg)', borderBottom:'2px solid var(--accent)' }}>
                            <td colSpan={12} style={{ padding:'20px 24px' }}><DetailGrid geo={geo} cli={cli} v={v} isMobile={false} /></td>
                          </tr>
                        ]
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {data.total>limit&&<button onClick={()=>setLimit(l=>l+100)} style={{ ...btnSecondary, marginTop:16, fontSize:12 }}>Load more ({data.total-limit} remaining)</button>}
            </>
          ))}
        </div>
      </div>
    </div>
    </Overlay>
  )
}

function Stat({ label, value }) {
  return (
    <div style={{ flexShrink:0 }}>
      <div style={{ fontSize:20, fontWeight:800, color:'var(--text-1)', lineHeight:1 }}>{value}</div>
      <div style={{ fontSize:10, color:'var(--text-2)', marginTop:3, textTransform:'uppercase', letterSpacing:'0.05em', fontWeight:600 }}>{label}</div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Share Modal
// ---------------------------------------------------------------------------
function ShareModal({ page, onClose, onCopy }) {
  const url = `${window.location.origin}/p/${page.slug}`
  const qr = `https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(url)}&margin=10&color=1e293b`
  const [copied, setCopied] = useState(false)
  const copy = () => { navigator.clipboard.writeText(url).then(()=>{ setCopied(true); setTimeout(()=>setCopied(false),2000); onCopy?.() }) }
  return (
    <Overlay>
    <div style={{ position:'fixed', inset:0, zIndex:2000, background:'rgba(0,0,0,0.5)', display:'flex', alignItems:'center', justifyContent:'center', padding:16 }} onClick={onClose}>
      <div style={{ background:'var(--bg-base)', borderRadius:16, padding:28, maxWidth:420, width:'100%', boxShadow:'0 16px 64px rgba(0,0,0,0.25)' }} onClick={e=>e.stopPropagation()}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:20 }}>
          <div style={{ fontWeight:700, fontSize:16 }}>Share Page</div>
          <button aria-label="Close" onClick={onClose} style={{ ...btnGhost, padding:'6px 8px', borderRadius:8, display:'inline-flex', alignItems:'center', color:'var(--text-3)' }}><X size={16} strokeWidth={2} /></button>
        </div>
        <div style={{ textAlign:'center', marginBottom:20 }}>
          <img src={qr} alt="QR code" width={180} height={180} style={{ borderRadius:12, border:'1px solid var(--border)' }} />
          <div style={{ fontSize:12, color:'var(--text-2)', marginTop:8 }}>Scan to open on mobile</div>
        </div>
        <div style={{ background:'var(--card-bg)', border:'1px solid var(--border)', borderRadius:8, padding:'10px 12px', marginBottom:12, display:'flex', gap:8, alignItems:'center' }}>
          <span style={{ flex:1, fontSize:12, fontFamily:'monospace', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{url}</span>
          <button onClick={copy} style={{ ...btnPrimary, padding:'5px 12px', fontSize:12, whiteSpace:'nowrap' }}>{copied?'✓ Copied!':'Copy'}</button>
        </div>
        <a href={`/p/${page.slug}`} target="_blank" rel="noopener noreferrer"
          style={{ display:'block', textAlign:'center', fontSize:13, color:'var(--accent)', textDecoration:'none', padding:'8px', border:'1px solid var(--border)', borderRadius:8 }}>
          Open page ↗
        </a>
        <div style={{ marginTop:12, display:'flex', gap:8, justifyContent:'center' }}>
          {[
            { label:'Twitter / X', href:`https://twitter.com/intent/tweet?url=${encodeURIComponent(url)}&text=${encodeURIComponent(page.title||'Check this out')}` },
            { label:'WhatsApp', href:`https://wa.me/?text=${encodeURIComponent(`${page.title||''} ${url}`)}` },
            { label:'Email', href:`mailto:?subject=${encodeURIComponent(page.title||'Shared page')}&body=${encodeURIComponent(url)}` },
          ].map(s=>(
            <a key={s.label} href={s.href} target="_blank" rel="noopener noreferrer"
              style={{ fontSize:11, color:'var(--accent)', textDecoration:'none', border:'1px solid var(--border)', borderRadius:6, padding:'5px 10px', fontWeight:600 }}>
              {s.label}
            </a>
          ))}
        </div>
      </div>
    </div>
    </Overlay>
  )
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------
// Spreadsheet templates are built as rows, so formulas holding commas and
// quotes are quoted correctly, and their dates sit around today. `sheet` is
// the formatting (metadata.sheet) the picker applies with the content.
const isoDay = (offset) => {
  const d = new Date(Date.now() + offset * 864e5)
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
}
const INR = { type:'inr', decimals:0 }
const sheetTemplate = (name, icon, rows, sheet) => ({
  name, icon, content: toCSV(rows), sheet: sheet ? { v:1, header:true, freezeRows:1, ...sheet } : undefined,
})
const SHEET_TEMPLATES = [
  sheetTemplate('Blank', '📄', [
    ['Column A','Column B','Column C','Column D','Column E','Column F'],
    ...Array.from({ length:20 }, () => ['','','','','','']),
  ]),
  // The agency's own projects (Current Status, Nov 2026). Only amounts the
  // status notes state are filled in; the rest are left for the owner.
  sheetTemplate('Project revenue', '₹', [
    ['Client','Project','Type','Contract value','Billed','Received','Outstanding','Costs','Profit','Margin','Status','Notes'],
    ...[
      ['Birla Open Minds','PMS – Phase 1.3','One-time','','','','','In progress','Final invoice 15 Sep 2026, overdue. Maintenance retainer proposed; CR V3 awaiting approval'],
      ['Birla Open Minds','Innovine','Retainer','',40000,'','','In progress','₹40,000 one-time deployment + monthly retainer billed in advance (5 Oct, 5 Nov)'],
      ['Birla Open Minds','Innovine Smart Path – Zoho CRM','Implementation + licences','',20000,'','','In progress','₹20,000 advance; balance on completion; commission on licences'],
      ['Jacarti','Zoho Bigin','Licence resale','','','','','In progress','3 Zoho licences bought; billing structure pending'],
      ['The Works (Inhouse)','AI Ranking Tracker','Non-billable','','','','','Paused','Free-tier credits exhausted'],
      ['The Works (Inhouse)','Operation Management Console','Non-billable','','','','','Paused','Free-tier credits exhausted'],
      ['The Works (Inhouse)','Zoho People – Internal','Non-billable','','','','','In progress','Internal configuration and maintenance'],
    ].map(([client, project, type, contract, billed, received, costs, status, notes], i) => {
      const r = i + 2
      return [client, project, type, String(contract), String(billed), String(received), `=E${r}-F${r}`, String(costs),
        `=F${r}-H${r}`, `=IF(F${r}=0,0,I${r}/F${r})`, status, notes]
    }),
    ['Total','','','=SUM(D2:D8)','=SUM(E2:E8)','=SUM(F2:F8)','=SUM(G2:G8)','=SUM(H2:H8)','=SUM(I2:I8)','=IF(F9=0,0,I9/F9)','',''],
  ], { colWidths:{ 0:160, 1:220, 2:170, 11:380 },
       colFormats:{ 3:INR, 4:INR, 5:INR, 6:INR, 7:INR, 8:INR, 9:{ type:'percent', decimals:1 } }, colAlign:{ 10:'center' } }),
  sheetTemplate('Budget vs actual', '💰', [
    ['Category','Budget','Actual','Difference','Variance %','Notes'],
    ...[['Rent',45000,45000,''],['Salaries',350000,362000,'Two contractors this quarter'],['Software',18000,21500,''],
      ['Marketing',60000,48000,''],['Travel',25000,31200,'Client visits'],['Utilities',12000,10850,''],['Office supplies',8000,6400,'']]
      .map(([cat, budget, actual, note], i) => [cat, String(budget), String(actual), `=B${i+2}-C${i+2}`, `=IF(B${i+2}=0,0,D${i+2}/B${i+2})`, note]),
    ['Total','=SUM(B2:B8)','=SUM(C2:C8)','=B9-C9','=IF(B9=0,0,D9/B9)',''],
  ], { colWidths:{ 0:160, 5:220 }, colFormats:{ 1:INR, 2:INR, 3:INR, 4:{ type:'percent', decimals:1 } } }),
  sheetTemplate('Invoice tracker', '🧾', [
    ['Client','Invoice #','Date','Amount','GST 18%','Total','Status','Days outstanding'],
    ...[['Acme Traders',-64,120000,'Paid'],['Northwind Foods',-41,86500,'Paid'],['Globex Retail',-27,240000,'Sent'],
      ['Initech Labs',-12,54000,'Sent'],['Umbrella Health',-3,175000,'Draft']]
      .map(([client, offset, amount, status], i) => {
        const r = i + 2
        return [client, `INV-${String(i+1).padStart(3,'0')}`, isoDay(offset), String(amount), `=D${r}*18%`, `=D${r}+E${r}`, status,
          `=IF(G${r}="Paid","",DAYS(TODAY(),C${r}))`]
      }),
    ['Total','','','=SUM(D2:D6)','=SUM(E2:E6)','=SUM(F2:F6)','',''],
    ['Outstanding','','','','','=SUMIF(G2:G6,"<>Paid",F2:F6)','',''],
  ], { colWidths:{ 0:170, 1:100, 7:140 }, colFormats:{ 2:{ type:'date' }, 3:INR, 4:INR, 5:INR, 7:{ type:'number', decimals:0 } }, colAlign:{ 6:'center' } }),
  sheetTemplate('Project P&L', '📈', [
    ['Project','Client','Revenue','Direct cost','Overheads','Profit','Margin'],
    ...[['Website rebuild','Acme Traders',450000,210000,45000],['Mobile app','Northwind Foods',820000,515000,82000],
      ['Brand refresh','Globex Retail',260000,98000,26000],['Data migration','Initech Labs',380000,240000,38000]]
      .map(([project, client, revenue, cost, overheads], i) => {
        const r = i + 2
        return [project, client, String(revenue), String(cost), String(overheads), `=C${r}-D${r}-E${r}`, `=IF(C${r}=0,0,F${r}/C${r})`]
      }),
    ['Total','','=SUM(C2:C5)','=SUM(D2:D5)','=SUM(E2:E5)','=SUM(F2:F5)','=IF(C6=0,0,F6/C6)'],
  ], { colWidths:{ 0:160, 1:150 }, colFormats:{ 2:INR, 3:INR, 4:INR, 5:INR, 6:{ type:'percent', decimals:1 } } }),
  sheetTemplate('Inventory', '📦', [
    ['SKU','Item','Category','In stock','Reorder at','Unit cost','Stock value','Status'],
    ...[['Printer paper A4','Office',120,50,240],['Toner cartridge','Office',6,10,3400],['Laptop stand','Equipment',14,5,1850],
      ['USB-C hub','Equipment',3,8,2200],['Notebook','Stationery',240,100,85],['Whiteboard markers','Stationery',18,24,60]]
      .map(([item, category, stock, reorder, cost], i) => {
        const r = i + 2
        return [`SKU-${String(i+1).padStart(3,'0')}`, item, category, String(stock), String(reorder), String(cost), `=D${r}*F${r}`,
          `=IF(D${r}<=E${r},"Reorder","OK")`]
      }),
    ['Total','','','=SUM(D2:D7)','','','=SUM(G2:G7)','=COUNTIF(H2:H7,"Reorder")&" to reorder"'],
  ], { colWidths:{ 1:170 }, colFormats:{ 5:INR, 6:INR }, colAlign:{ 7:'center' } }),
  sheetTemplate('Task list', '✅', [
    ['Task','Owner','Priority','Status','Start','Due','Days left'],
    ...[['Draft proposal','Asha','High','Done',-14,-4],['Client review','Rahul','High','In progress',-3,4],
      ['Design mockups','Meera','Medium','In progress',-1,9],['Build first release','Vikram','High','Not started',5,26],
      ['Launch checklist','Asha','Low','Not started',20,33]]
      .map(([task, owner, priority, status, start, due], i) => {
        const r = i + 2
        return [task, owner, priority, status, isoDay(start), isoDay(due), `=IF(D${r}="Done","",DAYS(F${r},TODAY()))`]
      }),
    ['Open tasks','','','=COUNTIF(D2:D6,"<>Done")','','',''],
  ], { colWidths:{ 0:200 }, colFormats:{ 4:{ type:'date' }, 5:{ type:'date' }, 6:{ type:'number', decimals:0 } }, colAlign:{ 2:'center', 3:'center' } }),
]

// A new spreadsheet starts as the Blank template: a header row over twenty
// empty rows of six columns.
const BLANK_SHEET = SHEET_TEMPLATES[0]

const TEMPLATES = {
  doc: docTemplates(),
  markdown: [
    {
      name: 'Blank', icon: '📄',
      content: '',
    },
    {
      name: 'Article', icon: '📰',
      content: `# Article Title\n\n> A compelling one-line summary of your article.\n\n## Introduction\n\nWrite your opening paragraph here. Hook the reader with an interesting fact or question.\n\n## Main Section\n\nDevelop your ideas here. You can use **bold**, *italic*, or \`inline code\`.\n\n### Sub-section\n\nBreak down complex topics into smaller sections.\n\n## Conclusion\n\nSummarize your key points and leave the reader with a clear takeaway.\n\n---\n\n*Published by Author Name*`,
    },
    {
      name: 'Meeting Notes', icon: '📋',
      content: `# Meeting Notes\n\n**Date:** ${new Date().toLocaleDateString('en-IN',{timeZone:'Asia/Kolkata',year:'numeric',month:'long',day:'numeric'})}\n**Time:** \n**Location / Link:** \n**Attendees:** \n\n---\n\n## Agenda\n\n1. \n2. \n3. \n\n## Discussion\n\n### Topic 1\n\n\n\n### Topic 2\n\n\n\n## Action Items\n\n- [ ] Task — Owner — Due date\n- [ ] Task — Owner — Due date\n- [ ] Task — Owner — Due date\n\n## Next Meeting\n\n**Date:** \n**Topics:** `,
    },
    {
      name: 'Resume / CV', icon: '👤',
      content: `# Your Name\n\n📧 email@example.com · 📞 +1 (555) 000-0000 · 🌐 yourwebsite.com · 📍 City, Country\n\n---\n\n## Summary\n\nA brief professional summary (2-3 sentences) about your expertise and goals.\n\n## Experience\n\n### Job Title — Company Name\n*Month Year – Present · City, Country*\n\n- Key achievement or responsibility\n- Key achievement or responsibility\n- Key achievement or responsibility\n\n### Previous Job Title — Company Name\n*Month Year – Month Year · City, Country*\n\n- Key achievement\n- Key achievement\n\n## Education\n\n### Degree — University Name\n*Year – Year*\n\n## Skills\n\n**Technical:** Skill 1, Skill 2, Skill 3\n**Tools:** Tool 1, Tool 2, Tool 3\n**Languages:** English (Native), Other (Level)\n\n## Projects\n\n### Project Name\n[View project](https://example.com) — Brief description of the project and your role.\n\n---\n\n*References available upon request*`,
    },
    {
      name: 'Invoice', icon: '🧾',
      content: `# Invoice\n\n| | |\n|---|---|\n| **Invoice #** | INV-001 |\n| **Date** | ${new Date().toLocaleDateString('en-IN',{timeZone:'Asia/Kolkata'})} |\n| **Due Date** | ${new Date(Date.now()+30*864e5).toLocaleDateString('en-IN',{timeZone:'Asia/Kolkata'})} |\n| **Status** | 🟡 Pending |\n\n---\n\n## From\n\n**Your Name / Company**\nyour@email.com\nAddress Line 1\nCity, State, ZIP\n\n## Bill To\n\n**Client Name / Company**\nclient@email.com\nClient Address\n\n---\n\n## Services\n\n| Description | Qty | Rate | Amount |\n|---|---|---|---|\n| Service or product description | 1 | $1,000.00 | $1,000.00 |\n| Service or product description | 2 | $500.00 | $1,000.00 |\n\n---\n\n| | |\n|---|---|\n| **Subtotal** | $2,000.00 |\n| **Tax (0%)** | $0.00 |\n| **Total Due** | **$2,000.00** |\n\n---\n\n## Payment Details\n\n**Bank:** Bank Name\n**Account:** 0000 0000\n**Reference:** INV-001\n\n*Thank you for your business!*`,
    },
    {
      name: 'Product Spec', icon: '📐',
      content: `# Product / Feature Specification\n\n**Version:** 1.0 · **Status:** Draft · **Owner:** Your Name\n\n---\n\n## Overview\n\nOne paragraph describing what this product/feature does and why it exists.\n\n## Problem Statement\n\nWhat problem are we solving? Who has this problem?\n\n## Goals\n\n- Primary goal\n- Secondary goal\n\n## Non-Goals\n\n- What this does NOT do\n\n## User Stories\n\n> As a **[user type]**, I want to **[action]** so that **[benefit]**.\n\n## Requirements\n\n### Functional\n\n- [ ] Requirement 1\n- [ ] Requirement 2\n\n### Non-Functional\n\n- Performance: \n- Security: \n- Accessibility: \n\n## Design\n\n*Attach design links here*\n\n## Open Questions\n\n1. Question?\n\n## Timeline\n\n| Milestone | Date |\n|---|---|\n| Design complete | |\n| Dev complete | |\n| Launch | |`,
    },
  ],
  html: [
    {
      name: 'Blank', icon: '📄',
      content: `<!DOCTYPE html>\n<html lang="en">\n<head>\n  <meta charset="UTF-8">\n  <meta name="viewport" content="width=device-width, initial-scale=1.0">\n  <title>My Page</title>\n  <style>\n    * { box-sizing: border-box; margin: 0; padding: 0; }\n    body { font-family: -apple-system, sans-serif; color: #1e293b; background: #f8fafc; padding: 40px 24px; }\n  </style>\n</head>\n<body>\n  <h1>Hello World</h1>\n</body>\n</html>`,
    },
    {
      name: 'Landing Page', icon: '🚀',
      content: `<!DOCTYPE html>\n<html lang="en">\n<head>\n  <meta charset="UTF-8">\n  <meta name="viewport" content="width=device-width, initial-scale=1.0">\n  <title>Landing Page</title>\n  <style>\n    *{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1e293b;background:#fff}.hero{background:linear-gradient(135deg,#667eea,#764ba2);color:#fff;padding:80px 24px;text-align:center}.hero h1{font-size:clamp(28px,5vw,52px);font-weight:800;margin-bottom:16px;line-height:1.15}.hero p{font-size:clamp(14px,2vw,18px);opacity:.9;max-width:540px;margin:0 auto 32px}.btn{display:inline-block;background:#fff;color:#667eea;font-weight:700;padding:14px 32px;border-radius:50px;text-decoration:none;font-size:16px;transition:transform .15s}.btn:hover{transform:translateY(-2px)}.features{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:32px;padding:64px 24px;max-width:1000px;margin:0 auto}.feature{text-align:center;padding:32px 24px}.feature .icon{font-size:40px;margin-bottom:16px}.feature h3{font-size:20px;font-weight:700;margin-bottom:8px}.feature p{color:#64748b;line-height:1.6}.footer{background:#f8fafc;border-top:1px solid #e2e8f0;text-align:center;padding:32px;font-size:13px;color:#94a3b8}\n  </style>\n</head>\n<body>\n  <section class="hero">\n    <h1>Your Amazing Product</h1>\n    <p>A short description of what makes your product special and why people should care about it.</p>\n    <a href="#" class="btn">Get Started Free →</a>\n  </section>\n  <section class="features">\n    <div class="feature"><div class="icon">⚡</div><h3>Fast</h3><p>Blazing fast performance that keeps your users happy and engaged at all times.</p></div>\n    <div class="feature"><div class="icon">🔒</div><h3>Secure</h3><p>Enterprise-grade security built in from day one. Your data is always protected.</p></div>\n    <div class="feature"><div class="icon">🎯</div><h3>Simple</h3><p>Intuitive interface that anyone can use without reading a manual.</p></div>\n  </section>\n  <footer class="footer">© ${new Date().getFullYear()} Your Company · All rights reserved</footer>\n</body>\n</html>`,
    },
    {
      name: 'Bio / Profile', icon: '👤',
      content: `<!DOCTYPE html>\n<html lang="en">\n<head>\n  <meta charset="UTF-8">\n  <meta name="viewport" content="width=device-width, initial-scale=1.0">\n  <title>Profile</title>\n  <style>\n    *{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,sans-serif;background:#f8fafc;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}.card{background:#fff;border-radius:20px;box-shadow:0 4px 40px rgba(0,0,0,0.1);max-width:480px;width:100%;overflow:hidden}.cover{height:120px;background:linear-gradient(135deg,#667eea,#764ba2)}.content{padding:0 28px 32px;text-align:center}.avatar{width:96px;height:96px;border-radius:50%;border:4px solid #fff;background:#e2e8f0;margin:-48px auto 16px;display:flex;align-items:center;justify-content:center;font-size:40px;overflow:hidden}.name{font-size:24px;font-weight:800;color:#0f172a;margin-bottom:4px}.handle{color:#64748b;font-size:14px;margin-bottom:12px}.bio{color:#475569;line-height:1.6;font-size:14px;margin-bottom:24px}.links{display:flex;flex-direction:column;gap:10px}.link{display:block;padding:12px 20px;border:1px solid #e2e8f0;border-radius:12px;text-decoration:none;font-weight:600;color:#1e293b;font-size:14px;transition:background .15s}.link:hover{background:#f8fafc}.badge{display:inline-flex;align-items:center;gap:6px;background:#f1f5f9;border-radius:50px;padding:6px 14px;font-size:12px;color:#64748b;margin-bottom:20px}\n  </style>\n</head>\n<body>\n  <div class="card">\n    <div class="cover"></div>\n    <div class="content">\n      <div class="avatar">😊</div>\n      <div class="name">Your Name</div>\n      <div class="handle">@username</div>\n      <div class="badge">🌍 City, Country</div>\n      <div class="bio">Designer, developer & creator. I build things for the web and occasionally write about it. Always curious, always learning.</div>\n      <div class="links">\n        <a class="link" href="#">🌐 Personal Website</a>\n        <a class="link" href="#">🐦 Twitter / X</a>\n        <a class="link" href="#">💼 LinkedIn</a>\n        <a class="link" href="#">📧 Send me an email</a>\n      </div>\n    </div>\n  </div>\n</body>\n</html>`,
    },
  ],
  csv: SHEET_TEMPLATES,
  text: [
    { name: 'Blank', icon: '📄', content: '' },
    { name: 'Changelog', icon: '📝', content: `CHANGELOG\n=========\n\nv2.0.0 — ${new Date().toLocaleDateString('en-IN',{timeZone:'Asia/Kolkata'})}\n  ADDED: New feature description\n  CHANGED: Updated behavior description  \n  FIXED: Bug fix description\n  REMOVED: Deprecated feature\n\nv1.1.0 — Previous Date\n  ADDED: Feature\n  FIXED: Bug\n\nv1.0.0 — Initial Release\n  ADDED: Initial version` },
  ],
}

// ---------------------------------------------------------------------------
// Markdown Toolbar (Word-like)
// ---------------------------------------------------------------------------
// Upload an image/file to HF storage and insert a reference at the cursor.
// `format(res)` turns the upload result into the snippet for the content type.
function AssetButton({ textareaRef, value, onChange, format, label = '📎 Attach' }) {
  const [busy, setBusy] = useState(false)
  const inputRef = useRef(null)
  const onFile = async (e) => {
    const file = e.target.files?.[0]; e.target.value = ''
    if (!file) return
    setBusy(true)
    try {
      const res = await api.pages.uploadAsset(file)
      if (res?.error || res?.detail) throw new Error(res.error || res.detail)
      const snippet = format(res)
      const ta = textareaRef.current
      const start = ta ? ta.selectionStart : value.length
      const nv = value.slice(0, start) + snippet + value.slice(start)
      onChange(nv)
      setTimeout(() => { if (ta) { ta.focus(); ta.setSelectionRange(start + snippet.length, start + snippet.length) } }, 0)
    } catch (err) {
      alert('Upload failed: ' + (err?.message || err))
    } finally { setBusy(false) }
  }
  return (
    <>
      <input ref={inputRef} type="file" onChange={onFile} style={{ display:'none' }}
        accept="image/*,application/pdf,.csv,.txt,.md,.json,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx,video/mp4,audio/mpeg" />
      <button type="button" title="Upload & insert an image or file" disabled={busy}
        onMouseDown={e=>{ e.preventDefault(); if(!busy) inputRef.current?.click() }}
        style={{ background:'transparent', border:'none', borderRadius:5, padding:'4px 7px', fontSize:12, cursor:busy?'wait':'pointer', color:'var(--text-1)', userSelect:'none', whiteSpace:'nowrap' }}
        onMouseEnter={e=>e.target.style.background='var(--border)'}
        onMouseLeave={e=>e.target.style.background='transparent'}>
        {busy ? '⏳ Uploading…' : label}
      </button>
    </>
  )
}

// Load a whole .html file from disk into the editor, replacing the content.
// Read in the browser — nothing is uploaded until the page is saved.
function ImportHtmlButton({ value, onChange, onTitle, label = '📄 Upload HTML file' }) {
  const confirm = useConfirm()
  const inputRef = useRef(null)
  const onFile = async (e) => {
    const file = e.target.files?.[0]; e.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      if ((value || '').trim() && !(await confirm({
        title: 'Replace page content',
        message: `Replace the current content with "${file.name}"?`,
        confirmLabel: 'Replace',
      }))) return
      onChange(text)
      const t = text.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim()
      onTitle?.(t || file.name.replace(/\.html?$/i, ''))
    } catch (err) {
      alert('Could not read file: ' + (err?.message || err))
    }
  }
  return (
    <>
      <input ref={inputRef} type="file" onChange={onFile} style={{ display:'none' }} accept=".html,.htm,text/html" />
      <button type="button" title="Load a .html file from your computer"
        onMouseDown={e=>{ e.preventDefault(); inputRef.current?.click() }}
        style={{ background:'transparent', border:'none', borderRadius:5, padding:'4px 7px', fontSize:12, cursor:'pointer', color:'var(--text-1)', userSelect:'none', whiteSpace:'nowrap' }}
        onMouseEnter={e=>e.target.style.background='var(--border)'}
        onMouseLeave={e=>e.target.style.background='transparent'}>
        {label}
      </button>
    </>
  )
}

// Lists uploaded attachments referenced in the content with a delete action.
function AttachmentsBar({ content, onChange }) {
  const confirm = useConfirm()
  const [deleting, setDeleting] = useState(null)
  const assets = useMemo(() => extractAssets(content), [content])
  if (!assets.length) return null
  const remove = async (a) => {
    if (!(await confirm({
      title: 'Remove attachment',
      message: `Remove "${a.name}"? This deletes the file from storage and its reference from the page.`,
      confirmLabel: 'Remove',
    }))) return
    setDeleting(a.path)
    onChange(removeAssetRef(content, a.path))      // remove reference immediately
    try { await api.pages.deleteAsset(a.path) } catch { /* best-effort; reference already gone */ }
    setDeleting(null)
  }
  return (
    <div style={{ display:'flex', gap:8, flexWrap:'wrap', padding:'8px 12px', background:'var(--card-bg)', borderBottom:'1px solid var(--border)', alignItems:'center', flexShrink:0 }}>
      <span style={{ fontSize:11, fontWeight:600, color:'var(--text-2)', marginRight:4 }}>📎 {assets.length} attachment{assets.length!==1?'s':''}</span>
      {assets.map(a=>(
        <div key={a.path} style={{ display:'flex', alignItems:'center', gap:6, padding:'3px 6px 3px 4px', border:'1px solid var(--border)', borderRadius:6, background:'var(--bg-base)' }}>
          {a.isImg
            ? <img src={a.url} alt="" style={{ width:24, height:24, objectFit:'cover', borderRadius:4 }} />
            : <span style={{ fontSize:14 }}>📄</span>}
          <span style={{ fontSize:11, color:'var(--text-1)', maxWidth:140, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }} title={a.name}>{a.name}</span>
          <button type="button" title="Delete attachment" disabled={deleting===a.path}
            onClick={()=>remove(a)}
            style={{ border:'none', background:'transparent', color:'var(--fin-negative)', cursor:'pointer', fontSize:13, lineHeight:1, padding:'0 2px' }}>
            {deleting===a.path ? '…' : '✕'}
          </button>
        </div>
      ))}
    </div>
  )
}

// Format an uploaded asset into markdown or HTML markup
function formatAssetMd(res) {
  const url = absUrl(res.url)
  return res.is_image ? `![${res.filename||'image'}](${url})` : `[📎 ${res.filename||'file'}](${url})`
}
function formatAssetHtml(res) {
  const url = absUrl(res.url)
  return res.is_image
    ? `<img src="${url}" alt="${res.filename||''}" style="max-width:100%;height:auto" />`
    : `<a href="${url}" target="_blank" rel="noopener">📎 ${res.filename||'Download file'}</a>`
}

function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

// Find every uploaded page asset referenced in the content (relative or absolute)
function extractAssets(content) {
  if (!content) return []
  const re = /\/api\/public\/pages\/asset\/([^\s)"'<>]+)/g
  const seen = new Set(); const out = []
  let m
  while ((m = re.exec(content))) {
    const path = m[1].split('?')[0].split('#')[0]
    if (seen.has(path)) continue
    seen.add(path)
    const name = decodeURIComponent(path.split('/').pop() || path)
    const isImg = /\.(png|jpe?g|gif|webp|svg)$/i.test(path)
    out.push({ path, name, isImg, url: absUrl(`/api/public/pages/asset/${path}`) })
  }
  return out
}

// Remove every reference to an asset path from content (md image/link, html img/a, bare url)
function removeAssetRef(content, path) {
  const enc = escapeRegex(path)
  const urlPat = `[^\\s)"'<>]*\\/api\\/public\\/pages\\/asset\\/${enc}`
  let c = content
  c = c.replace(new RegExp(`!?\\[[^\\]]*\\]\\(\\s*${urlPat}\\s*\\)`, 'g'), '')        // markdown image/link
  c = c.replace(new RegExp(`<img[^>]*src=["']${urlPat}["'][^>]*>`, 'gi'), '')          // html <img>
  c = c.replace(new RegExp(`<a[^>]*href=["']${urlPat}["'][^>]*>[\\s\\S]*?<\\/a>`, 'gi'), '') // html <a>…</a>
  c = c.replace(new RegExp(urlPat, 'g'), '')                                            // any bare url
  return c
}

function MarkdownToolbar({ textareaRef, value, onChange, isMobile }) {
  const wrap = (before, after, placeholder = 'text') => {
    const ta = textareaRef.current
    if (!ta) return
    const start = ta.selectionStart; const end = ta.selectionEnd
    const sel = value.slice(start, end) || placeholder
    const newVal = value.slice(0, start) + before + sel + after + value.slice(end)
    onChange(newVal)
    setTimeout(() => { ta.focus(); ta.setSelectionRange(start + before.length, start + before.length + sel.length) }, 0)
  }
  const prefix = (pre, placeholder = 'text') => {
    const ta = textareaRef.current; if (!ta) return
    const start = ta.selectionStart; const end = ta.selectionEnd
    const lineStart = value.lastIndexOf('\n', start - 1) + 1
    const lineEnd = value.indexOf('\n', end); const le = lineEnd === -1 ? value.length : lineEnd
    const line = value.slice(lineStart, le)
    const stripped = line.replace(/^#+\s|^[-*+]\s|^\d+\.\s|^>\s/, '')
    const newLine = pre + stripped
    const newVal = value.slice(0, lineStart) + newLine + value.slice(le)
    onChange(newVal)
    setTimeout(() => { ta.focus(); ta.setSelectionRange(lineStart + newLine.length, lineStart + newLine.length) }, 0)
  }
  const insertAt = (text) => {
    const ta = textareaRef.current; if (!ta) return
    const start = ta.selectionStart
    const newVal = value.slice(0, start) + text + value.slice(start)
    onChange(newVal)
    setTimeout(() => { ta.focus(); ta.setSelectionRange(start + text.length, start + text.length) }, 0)
  }

  const tools = [
    { groups: [
      { tip:'Bold (Ctrl+B)', label:<b>B</b>, action:()=>wrap('**','**') },
      { tip:'Italic (Ctrl+I)', label:<i>I</i>, action:()=>wrap('*','*') },
      { tip:'Strikethrough', label:<del>S</del>, action:()=>wrap('~~','~~') },
      { tip:'Highlight', label:'🖊', action:()=>wrap('==','==') },
      { tip:'Inline Code', label:'`c`', action:()=>wrap('`','`','code'), mono:true },
    ]},
    { groups: [
      { tip:'Heading 1', label:'H1', action:()=>prefix('# '), bold:true },
      { tip:'Heading 2', label:'H2', action:()=>prefix('## '), bold:true },
      { tip:'Heading 3', label:'H3', action:()=>prefix('### '), bold:true },
    ]},
    { groups: [
      { tip:'Bullet List', label:'• —', action:()=>prefix('- ') },
      { tip:'Numbered List', label:'1.', action:()=>prefix('1. ') },
      { tip:'Checklist', label:'☐', action:()=>prefix('- [ ] ') },
      { tip:'Blockquote', label:'❝', action:()=>prefix('> ') },
    ]},
    { groups: [
      { tip:'Link', label:'🔗', action:()=>wrap('[','](https://)','link text') },
      { tip:'Image by URL (or use 📎 to upload)', label:'🖼', action:()=>insertAt('\n\n![description](https://paste-image-url-here)\n\n') },
      { tip:'Code Block', label:'```', action:()=>wrap('```\n','```','code here'), mono:true },
      { tip:'Table', label:'⊞', action:()=>insertAt('\n| Column 1 | Column 2 | Column 3 |\n|---|---|---|\n| Cell | Cell | Cell |\n| Cell | Cell | Cell |\n') },
      { tip:'Divider', label:'—', action:()=>insertAt('\n---\n') },
    ]},
  ]

  return (
    // On a phone the wrapped version became three stacked rows — 125px of
    // toolbar above a 286px editor. One row that scrolls sideways keeps every
    // tool reachable and costs a third of the height.
    <div style={{ display:'flex', gap:1, padding:'6px 8px', background:'var(--card-bg)', borderBottom:'1px solid var(--border)',
                  flexWrap:isMobile?'nowrap':'wrap', overflowX:isMobile?'auto':'visible', scrollbarWidth:'none',
                  alignItems:'center', flexShrink:0 }}>
      {tools.map((group, gi) => (
        <div key={gi} style={{ display:'flex', gap:1, marginRight:8, flexShrink:0 }}>
          {group.groups.map(t => (
            <button key={t.tip} title={t.tip} onMouseDown={e=>{ e.preventDefault(); t.action() }}
              style={{ background:'transparent', border:'none', borderRadius:5, padding:'4px 7px', fontSize:t.mono?12:13, cursor:'pointer', color:'var(--text-1)', fontWeight:t.bold?700:400, fontFamily:t.mono?'monospace':'inherit', lineHeight:1.3, transition:'background .1s', userSelect:'none' }}
              onMouseEnter={e=>e.target.style.background='var(--border)'}
              onMouseLeave={e=>e.target.style.background='transparent'}>
              {t.label}
            </button>
          ))}
          {gi < tools.length-1 && <div style={{ width:1, background:'var(--border)', margin:'2px 4px' }} />}
        </div>
      ))}
      <div style={{ width:1, background:'var(--border)', margin:'2px 4px', flexShrink:0 }} />
      <span style={{ flexShrink:0 }}>
        <AssetButton textareaRef={textareaRef} value={value} onChange={onChange} format={formatAssetMd} label={isMobile ? '📎 Image' : '📎 Image / File'} />
      </span>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Word count / reading time
// ---------------------------------------------------------------------------
function docStats(content, contentType) {
  if (!content) return { words:0, chars:0, readTime:'< 1 min', lines:0 }
  const chars = content.length
  if (contentType === 'csv') {
    const rows = parseCSV(content)
    const cols = rows.reduce((n, r) => Math.max(n, r.length), 0)
    return { words:0, chars, readTime:'—', lines:rows.length, label:`${rows.length.toLocaleString('en-IN')} rows × ${cols} columns` }
  }
  if (contentType === 'doc') {
    const words = docWordCount(content)
    const mins = Math.max(1, Math.round(words / 200))
    return { words, chars, lines:0, readTime:`${mins} min read`, label:`${words.toLocaleString('en-IN')} words` }
  }
  // A web page or artifact counts the words a visitor reads, not its markup.
  const text = contentType === 'html' || contentType === 'artifact'
    ? content.replace(/<(script|style|template|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&[#a-z0-9]+;/gi, ' ')
    : content
  const words = text.trim().split(/\s+/).filter(Boolean).length
  const lines = content.split('\n').length
  const mins = Math.max(1, Math.round(words / 200))
  return { words, chars, lines, readTime:`${mins} min read`, label:`${words.toLocaleString('en-IN')} words` }
}

// ---------------------------------------------------------------------------
// Templates picker
// ---------------------------------------------------------------------------
function TemplatePicker({ contentType, onSelect }) {
  const list = TEMPLATES[contentType] || TEMPLATES.markdown
  return (
    <div style={{ display:'flex', gap:8, padding:'8px 12px', background:'var(--card-bg)', borderBottom:'1px solid var(--border)', overflowX:'auto', flexShrink:0 }}>
      <span style={{ fontSize:11, color:'var(--text-2)', fontWeight:600, whiteSpace:'nowrap', alignSelf:'center' }}>Templates:</span>
      {list.map(t=>(
        <button key={t.name} onClick={()=>onSelect(t)} style={{ ...btnTiny, whiteSpace:'nowrap', fontSize:11, padding:'4px 10px', flexShrink:0 }}>
          {t.icon} {t.name}
        </button>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Version History Panel
// ---------------------------------------------------------------------------
function VersionHistoryPanel({ pageId, currentContent, currentContentType, onRestore, beforeRestore }) {
  const confirm = useConfirm()
  const [versions, setVersions] = useState(null)
  const [loading, setLoading] = useState(true)
  const [previewVer, setPreviewVer] = useState(null) // { id, title, content, content_type, version_num, saved_at }
  const [previewLoading, setPreviewLoading] = useState(false)
  const [restoring, setRestoring] = useState(null)
  const [toast, setToast] = useState('')

  useEffect(() => {
    if (!pageId) { setLoading(false); setVersions([]); return }
    setLoading(true)
    api.pages.versions(pageId)
      .then(r => { setVersions(r.items || []); setLoading(false) })
      .catch(() => { setVersions([]); setLoading(false) })
  }, [pageId])

  const loadPreview = async (ver) => {
    if (previewVer?.id === ver.id) { setPreviewVer(null); return }
    setPreviewLoading(ver.id)
    try {
      const full = await api.pages.getVersion(pageId, ver.id)
      setPreviewVer(full)
    } catch { setPreviewVer(null) }
    setPreviewLoading(null)
  }

  const handleRestore = async (ver) => {
    if (!(await confirm({
      title: `Restore version ${ver.version_num}`,
      message: `Restore the version saved ${formatIst(ver.saved_at)}? Your current content is saved as a new version first, so nothing is lost.`,
      confirmLabel: 'Restore',
      tone: 'default',
    }))) return
    setRestoring(ver.id)
    try {
      // Anything still being saved lands first (and so is kept in History);
      // nothing queued is written over the restored copy afterwards.
      await beforeRestore?.()
      // The server restores the content but not the sheet's formatting, so a
      // spreadsheet's column formats are written back from the version too
      // (they are what its preview showed, and they match its columns).
      let full = previewVer?.id === ver.id ? previewVer : null
      if (!full && ver.content_type === 'csv') full = await api.pages.getVersion(pageId, ver.id).catch(() => null)
      const r = await api.pages.restoreVersion(pageId, ver.id)
      if (r.ok && r.page) {
        let restored = r.page
        const versionSheet = full ? full.metadata?.sheet : r.page.metadata?.sheet
        if (restored.content_type === 'csv' && JSON.stringify(versionSheet ?? null) !== JSON.stringify(restored.metadata?.sheet ?? null)) {
          const metadata = { ...(restored.metadata || {}), sheet: versionSheet }
          if (!versionSheet) delete metadata.sheet
          const updated = await api.pages.update(pageId, { metadata }).catch(() => null)
          if (updated?.id) restored = updated
        }
        onRestore(restored, versionSheet, ver)
        return
      }
      setToast('Restore failed')
    } catch (e) { setToast(friendlyError(e)) }
    setRestoring(null)
  }

  const fmtTime = (ts) => {
    if (!ts) return '—'
    const d = new Date(ts)
    const now = new Date()
    const diff = Math.floor((now - d) / 1000)
    if (diff < 60) return 'just now'
    if (diff < 3600) return `${Math.floor(diff/60)}m ago`
    if (diff < 86400) return `${Math.floor(diff/3600)}h ago`
    return d.toLocaleString('en-IN', { timeZone:'Asia/Kolkata', day:'numeric', month:'short', hour:'numeric', minute:'2-digit' })
  }

  if (!pageId) return (
    <div style={{ flex:1, display:'flex', alignItems:'center', justifyContent:'center', flexDirection:'column', gap:8, color:'var(--text-2)', fontSize:13 }}>
      <div style={{ fontSize:32 }}>🕐</div>
      <div style={{ fontWeight:600 }}>Save the page first to enable version history</div>
      <div style={{ fontSize:12 }}>Every edit saves automatically, and a version is kept at most every 5 minutes while you edit</div>
    </div>
  )

  return (
    <div style={{ flex:1, overflow:'hidden', display:'flex', gap:0 }}>
      {/* Version list (left) */}
      <div style={{ width:previewVer ? 260 : '100%', minWidth:220, borderRight:'1px solid var(--border)', overflowY:'auto', flexShrink:0 }}>
        {toast && (
          <div style={{ padding:'10px 16px', background:'var(--fin-pos-bg)', color:'var(--fin-positive)', fontSize:12, fontWeight:600, borderBottom:'1px solid var(--border)' }}>{toast}</div>
        )}
        <div style={{ padding:'10px 14px', borderBottom:'1px solid var(--border)', display:'flex', alignItems:'center', justifyContent:'space-between' }}>
          <span style={{ fontSize:11, fontWeight:700, color:'var(--text-2)', textTransform:'uppercase', letterSpacing:'0.06em' }}>Version History</span>
          <button onClick={()=>{ setLoading(true); api.pages.versions(pageId).then(r=>{setVersions(r.items||[]);setLoading(false)}).catch(()=>setLoading(false)) }}
            style={{ fontSize:12, color:'var(--accent)', border:'none', background:'none', cursor:'pointer', padding:'2px 4px' }}>↻</button>
        </div>
        {loading ? (
          <div style={{ padding:'12px 16px' }}><SkeletonList rows={4} compact label="Loading history" /></div>
        ) : !versions?.length ? (
          <div style={{ padding:'24px 16px', fontSize:13, color:'var(--text-2)', textAlign:'center' }}>
            <div style={{ fontSize:28, marginBottom:8 }}>📭</div>
            No versions yet. While you edit, a version is kept at most every 5 minutes, and whenever someone else saves over your work.
          </div>
        ) : (
          <div>
            {/* Current state indicator */}
            <div style={{ padding:'10px 14px', borderBottom:'1px solid var(--border)', background:'var(--fin-pos-bg)' }}>
              <div style={{ fontSize:12, fontWeight:700, color:'var(--fin-positive)' }}>● Current version</div>
              <div style={{ fontSize:11, color:'var(--fin-positive)', marginTop:2 }}>
                {currentContent ? docStats(currentContent, currentContentType).label || '—' : '—'}
              </div>
            </div>
            {versions.map(ver => {
              const isSelected = previewVer?.id === ver.id
              const isRestoring = restoring === ver.id
              return (
                <div key={ver.id} style={{ borderBottom:'1px solid var(--border)', padding:'10px 14px', background:isSelected?'var(--card-bg)':'transparent', cursor:'pointer' }}
                  onClick={() => loadPreview(ver)}>
                  <div style={{ display:'flex', alignItems:'center', gap:6, marginBottom:4 }}>
                    <div style={{ fontSize:11, fontWeight:700, color:'var(--accent)', background:'var(--card-bg)', border:'1px solid var(--border)', borderRadius:10, padding:'1px 6px', flexShrink:0 }}>
                      v{ver.version_num}
                    </div>
                    <div style={{ fontSize:12, color:'var(--text-1)', fontWeight:isSelected?700:400, flex:1, minWidth:0, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                      {ver.title || 'Untitled'}
                    </div>
                  </div>
                  <div style={{ fontSize:11, color:'var(--text-2)' }}>
                    {fmtTime(ver.saved_at)}
                    {ver.word_count > 0 && ` · ${ver.word_count.toLocaleString('en-IN')} words`}
                    {ver.note && <span style={{ color:'var(--chart-3)' }}> · {ver.note}</span>}
                  </div>
                  {ver.saved_by_name && <div style={{ fontSize:10, color:'var(--text-2)', marginTop:2 }}>by {ver.saved_by_name}</div>}
                  {isSelected && (
                    <button
                      onClick={e=>{ e.stopPropagation(); handleRestore(ver) }}
                      disabled={isRestoring}
                      style={{ marginTop:8, width:'100%', padding:'5px 10px', fontSize:12, fontWeight:600, border:'1px solid var(--accent)', borderRadius:6, background:'var(--accent-btn)', color:'var(--accent-fg)', cursor:'pointer', opacity:isRestoring?0.6:1 }}>
                      {isRestoring ? 'Restoring…' : '↩ Restore this version'}
                    </button>
                  )}
                  {previewLoading === ver.id && (
                    <div style={{ fontSize:11, color:'var(--text-2)', marginTop:4 }}>Loading preview…</div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Preview pane (right) */}
      {previewVer && (
        <div style={{ flex:1, overflow:'auto', display:'flex', flexDirection:'column' }}>
          <div style={{ padding:'10px 16px', borderBottom:'1px solid var(--border)', display:'flex', alignItems:'center', gap:10, background:'var(--card-bg)', flexShrink:0 }}>
            <span style={{ fontSize:12, fontWeight:700 }}>Preview: v{previewVer.version_num}</span>
            <span style={{ fontSize:11, color:'var(--text-2)' }}>{previewVer.title}</span>
            <span style={{ fontSize:11, color:'var(--text-2)', marginLeft:'auto' }}>{formatIst(previewVer.saved_at)}</span>
            <button onClick={()=>setPreviewVer(null)} style={{ fontSize:18, border:'none', background:'none', cursor:'pointer', color:'var(--text-2)', lineHeight:1 }}>×</button>
          </div>
          <div style={{ flex:1, overflow:'auto', background:previewVer.content_type === 'csv' ? 'var(--bg-base)' : previewVer.content_type === 'doc' ? 'var(--card-bg)' : '#fff', padding:'20px 24px' }}>
            <ContentPreview contentType={previewVer.content_type} content={previewVer.content} meta={previewVer.metadata?.sheet} />
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Page Drawer — Advanced editor
// ---------------------------------------------------------------------------
const CONTENT_TYPES = [
  { value:'doc',         label:'Document',           hint:'Block editor — type / for commands' },
  { value:'markdown',    label:'Markdown (classic)', hint:'Rich text written as Markdown' },
  { value:'html',        label:'Web page',           hint:'HTML / CSS / JS' },
  { value:'artifact',    label:'Artifact',           hint:'Interactive mini-app: calculator, form, dashboard' },
  { value:'csv',         label:'Spreadsheet',        hint:'Editable grid / table' },
  { value:'text',        label:'Plain text',         hint:'Plain text / code' },
]

// Prompt-driven page generation.
//
// Published pages are served as their own document, so the model may use
// JavaScript, external stylesheets and web fonts freely. What it cannot use is
// a relative file path or persistent storage, and `warnings` reports anything
// of that kind in the result rather than letting the author find out after
// publishing.
const AI_EXAMPLES = {
  html: [
    'A one-page Q3 client update with a hero, three KPI cards and a delivery timeline',
    'A pricing page for a web design retainer with three tiers and an FAQ',
    'A project proposal page with scope, milestones and a payment schedule table',
  ],
  markdown: [
    'A monthly delivery status report with sections per project',
    'A scope-of-work document for a website redesign engagement',
    'An onboarding checklist for a new client',
  ],
}

// Opened from the editor's menu (open/onOpenChange); closed, only a
// runtime-error banner from the preview is shown.
function AiComposer({ contentType, content, onApply, isMobile, open: openProp, onOpenChange }) {
  const confirm = useConfirm()
  const [openState, setOpenState]     = useState(false)
  const open = openProp ?? openState
  const setOpen = (v) => { const next = typeof v === 'function' ? v(open) : v; if (onOpenChange) onOpenChange(next); else setOpenState(next) }
  const [prompt, setPrompt]           = useState('')
  const [busy, setBusy]               = useState(false)
  const [elapsed, setElapsed]         = useState(0)
  const [err, setErr]                 = useState('')
  const [note, setNote]               = useState(null)
  const [refine, setRefine]           = useState(true)

  // ── Agent Studio additions ──────────────────────────────────────────
  const [mode, setMode]               = useState('idle') // idle | interviewing | streaming | section-edit | error-fix
  const [interview, setInterview]     = useState(null)   // {questions: [...]}
  const [streamDraft, setStreamDraft] = useState('')     // live-streamed HTML
  const [thought, setThought]         = useState('')     // thought frame text
  const [plan, setPlan]               = useState(null)    // plan frame {sections: [...]}
  const [edits, setEdits]             = useState([])      // applied edit frames
  const [streamMode, setStreamMode]   = useState('create') // 'create' | 'edit'
  const [pageError, setPageError]     = useState(null)    // {message, lineno, ...}
  const [sectionEdit, setSectionEdit] = useState(null)    // {sectionId, prompt}
  const abortRef                      = useRef(null)

  const hasContent = (content || '').trim().length > 0
  const examples = AI_EXAMPLES[contentType] || AI_EXAMPLES.html

  // Elapsed time counter
  useEffect(() => {
    if (!busy) { setElapsed(0); return }
    const t0 = Date.now()
    const id = setInterval(() => setElapsed(Math.round((Date.now() - t0) / 1000)), 1000)
    return () => clearInterval(id)
  }, [busy])

  // Listen for postMessage from the preview iframe (error capture + section click)
  useEffect(() => {
    const handler = (e) => {
      if (!e.data || typeof e.data !== 'object') return
      if (e.data.type === '__ft_page_error') {
        setPageError({
          message: e.data.message || 'Unknown error',
          lineno: e.data.lineno || 0,
          colno: e.data.colno || 0,
          stack: e.data.stack || '',
        })
      }
      if (e.data.type === '__ft_section_click' && e.data.sectionId) {
        setSectionEdit({ sectionId: e.data.sectionId, prompt: '' })
        setMode('section-edit')
        setOpen(true)
      }
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
  }, [])

  // ── Interview flow ──────────────────────────────────────────────────
  const runInterview = async () => {
    const p = prompt.trim()
    if (!p || busy) return
    setBusy(true); setErr(''); setNote(null); setInterview(null)
    try {
      const res = await api.pages.aiInterview({ prompt: p, content_type: contentType })
      if (res.needs_interview && res.questions?.length) {
        setInterview(res)
        setMode('interviewing')
      } else {
        // Prompt is specific enough — go straight to streaming
        await runStream(p, null)
        return
      }
    } catch (e) {
      setErr(e.message || 'Interview analysis failed.')
    } finally {
      setBusy(false)
    }
  }

  // ── SSE streaming generation ────────────────────────────────────────
  const runStream = async (promptText, clarifications) => {
    const p = (promptText || prompt).trim()
    if (!p) return
    // Replacing is destructive and there is no undo beyond version history.
    if (hasContent && !refine) {
      const ok = await confirm({
        title: 'Replace this page?',
        message: 'The current content will be replaced by the generated page. Your last saved version stays in history.',
        confirmLabel: 'Replace',
      })
      if (!ok) return
    }
    setBusy(true); setErr(''); setNote(null); setStreamDraft(''); setThought(''); setPlan(null); setEdits([])
    setMode('streaming'); setInterview(null)

    const controller = new AbortController()
    abortRef.current = controller

    try {
      const res = await api.pages.aiStream({
        prompt: p,
        content_type: contentType,
        existing: (refine && hasContent) ? content : undefined,
        clarifications: clarifications || undefined,
      }, { signal: controller.signal })

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let fullContent = ''
      let doneFrame = null

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        // Parse SSE lines from buffer
        const lines = buffer.split('\n')
        buffer = lines.pop() || '' // keep the incomplete last line

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          const data = line.slice(6).trim()
          if (!data || data === '[DONE]') continue
          try {
            const frame = JSON.parse(data)
            if (frame.type === 'thought') {
              setThought(frame.text || '')
              if (frame.mode) setStreamMode(frame.mode)
            } else if (frame.type === 'edit') {
              // A revision reports each change it applied, so the author sees
              // what was touched rather than a wall of regenerated markup.
              setEdits(e => [...e, frame])
            } else if (frame.type === 'plan') {
              setPlan(frame)
            } else if (frame.type === 'delta') {
              fullContent += frame.delta
              setStreamDraft(fullContent)
            } else if (frame.type === 'done') {
              doneFrame = frame
            } else if (frame.type === 'error') {
              throw new Error(frame.message || 'Generation failed')
            }
          } catch (parseErr) {
            if (parseErr.message && !parseErr.message.includes('JSON')) throw parseErr
          }
        }
      }

      if (doneFrame) {
        onApply(doneFrame.content)
        setNote({
          model: doneFrame.model_short || doneFrame.model || '',
          warnings: doneFrame.warnings || [],
        })
        setPrompt('')
      } else if (fullContent.trim()) {
        // No done frame but we have content — use what we streamed
        onApply(fullContent)
        setNote({ model: '', warnings: ['Stream ended without a final frame'] })
        setPrompt('')
      }
    } catch (e) {
      if (e.name !== 'AbortError') {
        setErr(e.message || 'Generation failed. Try again, or rephrase the prompt.')
      }
    } finally {
      setBusy(false)
      setMode('idle')
      abortRef.current = null
    }
  }

  // ── Classic non-streaming generation (fallback) ─────────────────────
  const runClassic = async () => {
    const p = prompt.trim()
    if (!p || busy) return
    if (hasContent && !refine) {
      const ok = await confirm({
        title: 'Replace this page?',
        message: 'The current content will be replaced by the generated page. Your last saved version stays in history.',
        confirmLabel: 'Replace',
      })
      if (!ok) return
    }
    setBusy(true); setErr(''); setNote(null)
    try {
      const res = await api.pages.aiGenerate({
        prompt: p,
        content_type: contentType,
        existing: (refine && hasContent) ? content : undefined,
      })
      onApply(res.content)
      setNote({ model: res.model, warnings: res.warnings || [] })
      setPrompt('')
    } catch (e) {
      setErr(e.message || 'Generation failed. Try again, or rephrase the prompt.')
    } finally {
      setBusy(false)
    }
  }

  // ── Section surgery ─────────────────────────────────────────────────
  const runSectionEdit = async () => {
    if (!sectionEdit?.sectionId || !sectionEdit?.prompt?.trim() || busy) return
    setBusy(true); setErr('')
    try {
      const res = await api.pages.aiSectionEdit({
        content: content,
        section_id: sectionEdit.sectionId,
        prompt: sectionEdit.prompt,
      })
      onApply(res.content)
      setNote({
        model: res.model_short || '',
        warnings: res.warnings || [],
      })
      setSectionEdit(null)
      setMode('idle')
    } catch (e) {
      setErr(e.message || 'Section edit failed.')
    } finally {
      setBusy(false)
    }
  }

  // ── Error self-healing ──────────────────────────────────────────────
  const runFixError = async () => {
    if (!pageError || busy) return
    setBusy(true); setErr(''); setMode('error-fix')
    try {
      const res = await api.pages.aiFixError({
        content: content,
        error: pageError,
      })
      onApply(res.content)
      setNote({
        model: res.model_short || '',
        warnings: res.warnings || [],
      })
      setPageError(null)
      setMode('idle')
    } catch (e) {
      setErr(e.message || 'Auto-fix failed.')
    } finally {
      setBusy(false)
    }
  }

  // ── Cancel streaming ────────────────────────────────────────────────
  const cancel = () => {
    if (abortRef.current) abortRef.current.abort()
    setBusy(false)
    setMode('idle')
  }

  // Main run handler — uses interview + streaming by default
  const run = () => runInterview()

  if (!open) {
    // Self-healing error banner: visible even when the studio is closed.
    if (!pageError) return null
    return (
      <div style={{ padding:'6px 8px', background:'var(--card-bg)', borderBottom:'1px solid var(--border)', flexShrink:0 }}>
        <div style={{ padding:'6px 10px', background:'var(--fin-neg-bg)', border:'1px solid var(--fin-neg-border)', borderRadius:'var(--radius, 8px)', display:'flex', alignItems:'center', gap:8, fontSize:12 }}>
          <span style={{ color:'var(--fin-negative)' }}>Runtime error: {pageError.message.slice(0, 80)}</span>
          <button onClick={runFixError} disabled={busy}
            style={{ ...btnPrimary, padding:'3px 10px', fontSize:11, background:'var(--danger-btn)', color:'var(--danger-fg)', marginLeft:'auto', flexShrink:0 }}>
            Auto-fix
          </button>
        </div>
      </div>
    )
  }

  return (
    <div style={{ padding:isMobile?'10px 12px':'10px 14px', background:'var(--card-bg)', borderBottom:'1px solid var(--border)', flexShrink:0, display:'flex', flexDirection:'column', gap:8 }}>
      <div style={{ display:'flex', alignItems:'center', gap:8 }}>
        <span style={{ fontSize:12, fontWeight:700 }}>✨ Agent Studio</span>
        {mode === 'streaming' && (
          <span style={{ fontSize:11, color:'var(--accent)', fontWeight:600 }}>
            ● Live streaming
          </span>
        )}
        <button onClick={()=>setOpen(false)} style={{ ...btnGhost, fontSize:11, padding:'2px 8px', marginLeft:'auto' }}>Hide</button>
      </div>

      {/* ── Section Edit Mode ──────────────────────────────────────────── */}
      {mode === 'section-edit' && sectionEdit && (
        <div style={{ padding:'10px 12px', background:'color-mix(in srgb, var(--accent) 6%, transparent)', borderRadius:'var(--radius, 8px)', border:'1px solid var(--border)', display:'flex', flexDirection:'column', gap:8 }}>
          <span style={{ fontSize:12, fontWeight:600, color:'var(--text-1)' }}>
            ✏️ Editing section: <code style={{ background:'var(--bg-base)', padding:'1px 6px', borderRadius:4, fontSize:11 }}>{sectionEdit.sectionId}</code>
          </span>
          <textarea
            value={sectionEdit.prompt}
            onChange={e => setSectionEdit(prev => ({ ...prev, prompt: e.target.value }))}
            onKeyDown={e => { if ((e.metaKey||e.ctrlKey) && e.key === 'Enter') runSectionEdit() }}
            placeholder='What should change? e.g. "make this a 3-tier pricing layout with a monthly/annual toggle"'
            rows={2}
            disabled={busy}
            style={{ ...inputStyle, width:'100%', resize:'vertical', fontFamily:'inherit', lineHeight:1.5 }}
          />
          <div style={{ display:'flex', gap:8, justifyContent:'flex-end' }}>
            <button onClick={() => { setSectionEdit(null); setMode('idle') }} disabled={busy}
              style={{ ...btnGhost, fontSize:12 }}>Cancel</button>
            <button onClick={runSectionEdit} disabled={busy || !sectionEdit.prompt?.trim()}
              style={{ ...btnPrimary, fontSize:12, opacity:(busy||!sectionEdit.prompt?.trim())?0.6:1 }}>
              {busy ? `Editing… ${elapsed}s` : 'Apply change'}
            </button>
          </div>
        </div>
      )}

      {/* ── Self-healing error banner ──────────────────────────────────── */}
      {pageError && mode !== 'section-edit' && (
        <div style={{ padding:'8px 12px', background:'var(--fin-neg-bg)', border:'1px solid var(--fin-neg-border)', borderRadius:'var(--radius, 8px)', display:'flex', alignItems:'center', gap:8, flexWrap:'wrap' }}>
          <span style={{ fontSize:12, color:'var(--fin-negative)', flex:1, minWidth:0 }}>
            ⚠ Script error: {pageError.message.slice(0, 120)}
            {pageError.lineno > 0 && <span style={{ color:'var(--text-3)' }}> (line {pageError.lineno})</span>}
          </span>
          <button onClick={runFixError} disabled={busy}
            style={{ ...btnPrimary, padding:'4px 12px', fontSize:11, background:'var(--danger-btn)', color:'var(--danger-fg)', flexShrink:0 }}>
            {busy && mode === 'error-fix' ? `Fixing… ${elapsed}s` : '🔧 Auto-Fix with AI'}
          </button>
          <button onClick={() => setPageError(null)}
            style={{ ...btnGhost, padding:'4px 8px', fontSize:11 }}>Dismiss</button>
        </div>
      )}

      {/* ── Interview card ─────────────────────────────────────────────── */}
      {mode === 'interviewing' && interview?.questions?.length > 0 && (
        <AgentInterviewCard
          questions={interview.questions}
          onSubmit={(answers) => runStream(prompt, answers)}
          onSkip={() => runStream(prompt, null)}
          disabled={busy}
        />
      )}

      {/* ── Streaming status ───────────────────────────────────────────── */}
      {mode === 'streaming' && (
        <div style={{ display:'flex', flexDirection:'column', gap:6 }}>
          {thought && (
            <div style={{ fontSize:11, color:'var(--text-2)', fontStyle:'italic', padding:'4px 8px', background:'var(--bg-base)', borderRadius:'var(--radius, 8px)' }}>
              💭 {thought}
            </div>
          )}
          {plan && plan.sections?.length > 0 && (
            <div style={{ display:'flex', gap:4, flexWrap:'wrap', alignItems:'center' }}>
              <span style={{ fontSize:11, fontWeight:600, color:'var(--text-2)' }}>Sections:</span>
              {plan.sections.map(s => (
                <span key={s} style={{ fontSize:10, padding:'2px 8px', borderRadius:99, background:'color-mix(in srgb, var(--accent) 10%, transparent)', color:'var(--accent)', fontWeight:500 }}>
                  {s}
                </span>
              ))}
            </div>
          )}
          {edits.length > 0 ? (
            <div style={{ display:'flex', flexDirection:'column', gap:4 }}>
              {edits.map((e, i) => (
                <div key={i} style={{
                  display:'flex', alignItems:'baseline', gap:8, fontSize:11,
                  padding:'5px 9px', borderRadius:6,
                  background: e.ok ? 'var(--bg-base)' : 'color-mix(in srgb, var(--fin-warning) 12%, transparent)',
                  border:'1px solid var(--border)',
                }}>
                  <span style={{ color: e.ok ? 'var(--fin-positive)' : 'var(--fin-warning)', fontWeight:700, flexShrink:0 }}>
                    {e.ok ? '✓' : '⚠'}
                  </span>
                  <code style={{
                    flex:1, minWidth:0, overflow:'hidden', textOverflow:'ellipsis',
                    whiteSpace:'nowrap', color:'var(--text-2)', fontSize:10,
                  }}>{e.search}</code>
                  <span style={{ color:'var(--text-2)', flexShrink:0, fontVariantNumeric:'tabular-nums' }}>
                    {e.ok ? `−${e.removed} +${e.added}` : 'not found'}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <StreamingDraft
              content={streamDraft}
              label={streamMode === 'edit' ? 'Working out the edits' : 'Writing the page'}
            />
          )}
          <div style={{ display:'flex', alignItems:'center', gap:8 }}>
            <div style={{ flex:1, height:3, borderRadius:2, background:'var(--border)', overflow:'hidden' }}>
              <div style={{ width:'100%', height:'100%', background:'var(--accent)', animation:'indeterminate 1.5s infinite linear', transformOrigin:'left' }} />
            </div>
            <span style={{ fontSize:11, color:'var(--text-2)', flexShrink:0 }}>{elapsed}s</span>
            <button onClick={cancel} style={{ ...btnGhost, fontSize:11, padding:'2px 8px', color:'var(--fin-negative)' }}>Cancel</button>
          </div>
          <style>{`@keyframes indeterminate { 0% { transform:scaleX(0) translateX(-50%) } 50% { transform:scaleX(0.4) translateX(25%) } 100% { transform:scaleX(0) translateX(150%) } }`}</style>
        </div>
      )}

      {/* ── Prompt input (shown when not in interview/section-edit mode) ── */}
      {mode !== 'interviewing' && mode !== 'section-edit' && (
        <>
          <textarea
            value={prompt}
            onChange={e=>setPrompt(e.target.value)}
            onKeyDown={e=>{ if ((e.metaKey||e.ctrlKey) && e.key === 'Enter') run() }}
            placeholder={hasContent && refine
              ? 'What should change? e.g. "make the hero dark and add a testimonials section"'
              : 'Describe the page. e.g. "a Q3 client update with KPI cards and a timeline"'}
            rows={isMobile ? 3 : 2}
            disabled={busy}
            style={{ ...inputStyle, width:'100%', resize:'vertical', fontFamily:'inherit', lineHeight:1.5 }}
          />

          {!prompt && !busy && (
            <div style={{ display:'flex', gap:6, flexWrap:'wrap' }}>
              {examples.map(ex=>(
                <button key={ex} onClick={()=>setPrompt(ex)} disabled={busy}
                  style={{ fontSize:11, border:'1px solid var(--border)', borderRadius:99, padding:'3px 10px', background:'var(--bg-base)', color:'var(--text-2)', cursor:'pointer', textAlign:'left' }}>
                  {ex.length > 58 ? ex.slice(0, 58) + '…' : ex}
                </button>
              ))}
            </div>
          )}

          <div style={{ display:'flex', alignItems:'center', gap:10, flexWrap:'wrap' }}>
            {hasContent && (
              <label style={{ display:'inline-flex', alignItems:'center', gap:6, fontSize:12, color:'var(--text-2)', cursor:'pointer' }}>
                <input type="checkbox" checked={refine} onChange={e=>setRefine(e.target.checked)} disabled={busy} />
                Revise the current page
              </label>
            )}
            <div style={{ marginLeft:'auto', display:'flex', gap:6 }}>
              <button onClick={runClassic} disabled={busy || !prompt.trim()} title="Generate without streaming or interview"
                style={{ ...btnSecondary, fontSize:12, opacity:(busy||!prompt.trim())?0.6:1 }}>
                Classic
              </button>
              <button onClick={run} disabled={busy || !prompt.trim()}
                style={{ ...btnPrimary, opacity:(busy||!prompt.trim())?0.6:1 }}>
                {busy && mode !== 'streaming' ? `Generating… ${elapsed}s` : (hasContent && refine ? '✨ Revise' : '✨ Generate')}
              </button>
            </div>
          </div>
        </>
      )}

      {!busy && mode === 'idle' && (
        <div style={{ fontSize:10, color:'var(--text-2)', opacity:0.7 }}>
          💡 Tip: Click a section in Preview to edit it surgically. Runtime errors trigger auto-fix.
        </div>
      )}

      {err && <div style={{ fontSize:12, color:'var(--fin-negative)' }}>{err}</div>}
      {note && (
        <div style={{ fontSize:11, color:'var(--text-2)' }}>
          ✓ Generated with {note.model || 'AI'}. Review it in Preview before publishing.
          {note.warnings.length > 0 && (
            <span style={{ color:'var(--fin-warning)' }}>
              {' '}Check {note.warnings.join('; ')}.
            </span>
          )}
        </div>
      )}
    </div>
  )
}

// Expiry is entered and shown in IST. A live countdown makes it obvious how
// long the link has left without doing date arithmetic in your head.
// Everything an auto-save compares: a change to any of these is saved. While a
// live editing session owns a document's content (`liveContent`), the content
// is left out: the server saves it.
function snapOf(f, liveContent = false) {
  return JSON.stringify({
    title:f.title||'', content_type:f.content_type||'markdown', content:liveContent ? null : (f.content||''), slug:f.slug||'',
    description:f.description||'', folder:(f.folder||'').trim(), protect_source:!!f.protect_source,
    expires_at:f.expires_at||'',
    sheet:f.content_type === 'csv' && f.sheet ? f.sheet : null,
    full_width:f.content_type === 'doc' && !!f.full_width,
  })
}

// The editor's form, from a page as the API returns it (or a blank one).
function formOf(page, initialType, initialTitle = '') {
  const type = page?.content_type || initialType || 'doc'
  return {
    title:                page?.title ?? initialTitle ?? '',
    content_type:         type,
    content:              page?.content ?? (!page && type === 'csv' ? BLANK_SHEET.content : ''),
    slug:                 page?.slug || '',
    is_password_protected:!!page?.is_password_protected,
    password:             '',
    description:          page?.metadata?.description || '',
    folder:               page?.metadata?.folder || '',
    protect_source:       !!page?.metadata?.protect_source,
    expires_at:           page?.expires_at || '',
    sheet:                page?.metadata?.sheet,
    full_width:           !!page?.metadata?.full_width,
    // Edit counter: bumped by every change the author makes, so "is there
    // anything unsaved" never has to serialise the document on a keystroke.
    _v:                   0,
  }
}

// Content carried across a type switch. Markdown and plain text become a
// block document; a block document going back to a text type is written out
// as Markdown, so nothing typed is lost either way.
function convertContent(content, from, to) {
  if (!content || !content.trim() || from === to) return content
  if (to === 'doc') {
    if (parseDoc(content)) return content
    return serializeDoc(from === 'markdown' ? markdownToDoc(content) : plainTextToDoc(content))
  }
  if (from === 'doc') {
    const d = parseDoc(content)
    return d ? docToMarkdown(d) : content
  }
  return content
}

// Uploads go through the existing page-asset endpoint; the URL is made
// absolute because published pages are served from another origin.
async function uploadDocImage(file) {
  const res = await api.pages.uploadAsset(file)
  if (!res || res.error || res.detail) throw new Error(res?.detail || res?.error?.message || res?.error || 'Upload failed')
  if (!res.is_image) throw new Error('That file is not an image')
  return absUrl(res.url)
}

// Nothing in it worth keeping: no text, and no block but empty paragraphs.
function isBlankContent(content, type) {
  if (!content || !content.trim()) return true
  if (type === 'doc') {
    const d = parseDoc(content)
    if (!d) return false
    return (d.content || []).every(n => n.type === 'paragraph' && !(n.content || []).length)
  }
  return false
}

// The block document canvas: cover, icon and a Notion-style title over the
// editor, centred at reading width unless the page is set to full width.
function DocCanvas({ form, set, setContent, isMobile, stats, belowTitle, pageId, onLiveMode, isContentSaved, heading, titleRef: outerTitleRef }) {
  const editorRef = useRef(null)
  const innerTitleRef = useRef(null)
  const titleRef = outerTitleRef || innerTitleRef
  const [presenceSlot, setPresenceSlot] = useState(null)
  // Measured in the next frame: reading scrollHeight right after a keystroke
  // forces a layout of the whole document.
  useEffect(() => {
    const t = titleRef.current
    if (!t) return
    const raf = requestAnimationFrame(() => {
      t.style.height = 'auto'
      t.style.height = `${t.scrollHeight}px`
    })
    return () => cancelAnimationFrame(raf)
  }, [form.title, form.full_width, isMobile]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="ft-doc-scroll" style={{ flex:1, overflowY:'auto', overflowX:'hidden', background:'var(--card-bg)' }}>
      <div style={{ maxWidth: form.full_width ? 'none' : (isMobile ? 'none' : 720 + 192), margin:'0 auto', padding: isMobile ? '12px 16px 0' : '24px 96px 0', boxSizing:'border-box' }}>
        <div style={{ display:'flex', justifyContent:'flex-end', alignItems:'center', gap:10, fontSize:12, color:'var(--text-2)', minHeight:22, marginBottom:isMobile?4:8 }}>
          <span ref={setPresenceSlot} style={{ display:'inline-flex', marginRight:'auto', minWidth:0 }} />
          {stats?.label && <span aria-live="polite">{stats.label}</span>}
        </div>
        {heading}
        <textarea ref={titleRef} rows={1} aria-label="Page title" placeholder="Page title…" value={form.title}
          onChange={e=>set('title', e.target.value.replace(/\n/g, ' '))}
          onKeyDown={e=>{ if (e.key === 'Enter' || (e.key === 'ArrowDown' && e.currentTarget.selectionStart === e.currentTarget.value.length)) { e.preventDefault(); const ed = editorRef.current; if (ed && !ed.isDestroyed) { ed.view.focus(); ed.commands.focus('start') } } }}
          style={{ display:'block', width:'100%', resize:'none', overflow:'hidden', border:'none', outline:'none', background:'transparent', color:'var(--text-1)', fontFamily:'var(--font-sans)', fontSize:isMobile?30:40, fontWeight:700, lineHeight:1.2, letterSpacing:'-0.02em', padding:'0 2px', margin:'0 0 14px' }} />
        {belowTitle}
        <Suspense fallback={<div style={{ color:'var(--text-3)', fontSize:15, padding:'4px 2px' }}>Loading editor…</div>}>
          <CollabDoc pageId={pageId} value={form.content} onChange={setContent} uploadImage={uploadDocImage}
            onReady={ed => { editorRef.current = ed }} presenceSlot={presenceSlot}
            onModeChange={onLiveMode} isContentSaved={isContentSaved} />
        </Suspense>
      </div>
    </div>
  )
}

// One menu item: a row with an icon, optionally checked.
function MenuItem({ icon: Icon, label, onClick, checked, danger, disabled }) {
  return (
    <button type="button" role={checked == null ? 'menuitem' : 'menuitemradio'} aria-checked={checked == null ? undefined : !!checked}
      onClick={onClick} disabled={disabled}
      style={{ display:'flex', alignItems:'center', gap:10, width:'100%', minHeight:34, padding:'7px 12px', border:'none', background:'transparent', textAlign:'left', fontSize:13, fontWeight:500, cursor:disabled?'default':'pointer', borderRadius:7, color:danger?'var(--fin-negative)':'var(--text-1)', opacity:disabled?0.5:1 }}
      onMouseEnter={e=>{ e.currentTarget.style.background = danger ? 'var(--fin-neg-bg)' : 'var(--bg-base)' }}
      onMouseLeave={e=>{ e.currentTarget.style.background = 'transparent' }}>
      {Icon ? <Icon size={14} strokeWidth={1.9} style={{ flexShrink:0, opacity:0.8 }} /> : <span style={{ width:14 }} />}
      <span style={{ flex:1 }}>{label}</span>
      {checked && <Check size={13} style={{ color:'var(--accent)' }} />}
    </button>
  )
}

// The editor's "…" menu: everything that is not writing or publishing.
function EditorMenu({ children, label = 'More page options' }) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState(null)
  const btnRef = useRef(null)
  const menuRef = useRef(null)
  useEffect(() => {
    if (!open) return
    const r = btnRef.current?.getBoundingClientRect()
    if (r) setPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) })
    const down = (e) => { if (!menuRef.current?.contains(e.target) && !btnRef.current?.contains(e.target)) setOpen(false) }
    const key = (e) => { if (e.key === 'Escape') { setOpen(false); btnRef.current?.focus() } }
    document.addEventListener('mousedown', down)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key) }
  }, [open])
  const close = () => setOpen(false)
  return (
    <>
      <button ref={btnRef} type="button" aria-haspopup="menu" aria-expanded={open} aria-label={label} title="More"
        onClick={()=>setOpen(o=>!o)}
        style={{ ...btnGhost, padding:'6px 8px', display:'inline-flex', alignItems:'center', color:'var(--text-2)', background:open?'var(--card-bg)':'transparent' }}>
        <MoreHorizontal size={16} />
      </button>
      {open && createPortal(
        <div ref={menuRef} role="menu" aria-label="Page options" className="app-menu app-pop" onClick={e => { if (e.target.closest('button')) close() }}
          style={{ position:'fixed', top:pos?.top ?? 60, right:pos?.right ?? 12, width:240, maxHeight:'calc(100dvh - 80px)', overflowY:'auto', zIndex:3000, border:'1px solid var(--border)', borderRadius:12, boxShadow:'0 12px 32px rgba(0,0,0,0.16)', padding:5 }}>
          {typeof children === 'function' ? children(close) : children}
        </div>,
        document.body,
      )}
    </>
  )
}

const MenuLabel = ({ children }) => (
  <div style={{ padding:'8px 12px 3px', fontSize:10.5, fontWeight:700, textTransform:'uppercase', letterSpacing:'.07em', color:'var(--text-3)' }}>{children}</div>
)
const MenuSep = () => <div style={{ height:1, background:'var(--border)', margin:'4px 6px' }} />

function SaveIndicator({ state, dirty, isMobile }) {
  const s = state?.state
  let text = ''
  let color = 'var(--text-3)'
  if (s === 'saving') text = 'Saving…'
  else if (s === 'retrying' || s === 'waiting') { text = isMobile ? 'Retrying…' : 'Not saved · retrying'; color = 'var(--fin-warning)' }
  else if (s === 'error' || s === 'conflict' || s === 'trashed') { text = 'Not saved'; color = 'var(--fin-negative)' }
  else if (dirty) text = isMobile ? '' : 'Unsaved changes'
  else if (s === 'saved') { text = 'Saved'; color = 'var(--fin-positive)' }
  if (!text) return null
  return <span role="status" aria-live="polite" style={{ fontSize:12, color, whiteSpace:'nowrap', flexShrink:0 }}>{text}</span>
}

function Banner({ tone = 'warn', children, actions }) {
  const c = tone === 'error' ? { bg:'var(--fin-neg-bg)', bd:'var(--fin-neg-border)', fg:'var(--fin-negative)' }
    : tone === 'ok' ? { bg:'var(--fin-pos-bg)', bd:'var(--fin-pos-border)', fg:'var(--fin-positive)' }
    : { bg:'var(--fin-warn-bg)', bd:'var(--fin-warn-border)', fg:'var(--fin-warning)' }
  return (
    <div role={tone === 'ok' ? 'status' : 'alert'} style={{ display:'flex', alignItems:'center', gap:10, flexWrap:'wrap', padding:'8px 16px', background:c.bg, borderBottom:`1px solid ${c.bd}`, color:c.fg, fontSize:12.5, fontWeight:500, flexShrink:0 }}>
      <span style={{ flex:'1 1 220px', minWidth:0 }}>{children}</span>
      {actions && <span style={{ display:'inline-flex', gap:6, flexWrap:'wrap' }}>{actions}</span>}
    </div>
  )
}
const bannerBtn = { border:'1px solid currentColor', borderRadius:8, padding:'4px 10px', fontSize:12, fontWeight:600, cursor:'pointer', background:'transparent', color:'inherit', textDecoration:'none', display:'inline-flex', alignItems:'center', gap:5 }

/**
 * The page editor, in the main column beside the tree.
 *
 * page/ctx come from GET /api/pages/{id}/context (page is null for a new
 * page). Saving is continuous (pageSaver): onSaved reports every write so
 * the list and tree follow, onCreated reports the first one of a new page.
 */
function PageEditor({ page, ctx, initialType, initialTitle, folders = [], onClose, onSaved, onCreated, onOpenPage, onCreateChild, onTrash, onToast, editorApi, returnLabel }) {
  const confirm = useConfirm()
  const { hasPerm } = useAuth()
  const isMobile = useIsMobile()
  const textareaRef = useRef(null)
  const titleRef = useRef(null)
  const shareBtnRef = useRef(null)
  const mountedRef = useRef(true)

  // The save queue outlives this component: a save started as the editor
  // closes still finishes. It holds the page id once the page exists.
  const saverRef = useRef(null)
  if (!saverRef.current) {
    saverRef.current = createPageSaver({
      id: page?.id || null,
      baseUpdatedAt: page?.updated_at || null,
      create: (data) => api.pages.create(data),
      update: (id, data) => api.pages.update(id, data),
    })
  }
  const saver = saverRef.current
  const [currentId, setCurrentId] = useState(page?.id || null)
  const [form, setForm] = useState(() => formOf(page, initialType, initialTitle))
  const [appearance, setAppearance] = useState({ icon: page?.icon || '', cover: page?.cover || '' })
  const [isPublished, setIsPublished] = useState(!!page?.is_published)
  const [hasUnpublished, setHasUnpublished] = useState(!!page?.has_unpublished_changes)
  // Metadata keys this editor does not manage (set by other features) ride
  // along unchanged on every save instead of being dropped.
  const baseMetaRef = useRef(page?.metadata || {})
  // The link follows the title until the page is first published or the
  // link is edited by hand.
  const [slugManual, setSlugManual] = useState(!!(page?.published_at || page?.is_published || page?.metadata?.slug_manual))
  const metadataOf = (f) => ({
    ...baseMetaRef.current,
    description: f.description,
    folder: (f.folder || '').trim() || undefined,
    protect_source: f.protect_source || undefined,
    slug_manual: slugManual && !page?.published_at && !isPublished ? true : (baseMetaRef.current.slug_manual || undefined),
    // Sheet formatting belongs to spreadsheets; other types keep whatever
    // metadata.sheet they already carry.
    ...(f.content_type === 'csv' ? { sheet: f.sheet || undefined } : {}),
    ...(f.content_type === 'doc' ? { full_width: f.full_width || undefined } : {}),
  })
  const [tab, setTab] = useState('edit')
  const [error, setError] = useState('')
  const [fullscreen, setFullscreen] = useState(false)
  const editorRootRef = useRef(null)
  // Full screen covers the app: the app behind is made inert so Tab stays in
  // the editor (popovers and dialogs portal beside it and stay reachable),
  // Escape leaves when nothing else is open to close, and focus goes back to
  // the menu that started it.
  useEffect(() => {
    if (!fullscreen) return undefined
    const app = document.getElementById('root')
    if (app) app.inert = true
    const raf = requestAnimationFrame(() => {
      const root = editorRootRef.current
      if (root && !root.contains(document.activeElement)) root.focus()
    })
    const layerOpen = () => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')]
      .some(el => el !== editorRootRef.current && el.getClientRects().length > 0)
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || layerOpen()) return
      setFullscreen(false)
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      cancelAnimationFrame(raf)
      if (app) app.inert = false
      window.removeEventListener('keydown', onKey, true)
      requestAnimationFrame(() => editorRootRef.current?.querySelector('[aria-label="More page options"]')?.focus())
    }
  }, [fullscreen])
  const [saveState, setSaveState] = useState(null)   // { state, failures, error }
  const [conflict, setConflict] = useState(null)
  const [conflictBusy, setConflictBusy] = useState(false)
  const [notice, setNotice] = useState(null)          // { kind: 'published' | 'restored', text }
  const [shareOpen, setShareOpen] = useState(false)
  // A notification about a password request links to /pages/<id>?share=requests.
  const [openRequests] = useState(() => { try { return new URLSearchParams(window.location.search).get('share') === 'requests' } catch { return false } })
  const [pendingRequests, setPendingRequests] = useState(0)
  useEffect(() => { if (openRequests) setShareOpen(true) }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!currentId || !form.is_password_protected) { setPendingRequests(0); return undefined }
    let live = true
    Promise.resolve(api.pages.access?.(currentId)).then(r => { if (live && r) setPendingRequests(r.pending || 0) }).catch(() => {})
    return () => { live = false }
  }, [currentId, form.is_password_protected])
  const [publishing, setPublishing] = useState(false)
  const publishingRef = useRef(false)
  const [studioOpen, setStudioOpen] = useState(false)
  const [showTemplates, setShowTemplates] = useState(false)
  const [slugStatus, setSlugStatus] = useState(null)
  const [docEpoch, setDocEpoch] = useState(0)          // remounts the doc editor after a reload
  const charLimit = 5_000_000
  const savedSnapRef = useRef(snapOf(formOf(page, initialType, initialTitle)))
  // The edit counter (form._v) the server is known to hold.
  const [savedV, setSavedVState] = useState(0)
  const savedVRef = useRef(0)
  const setSavedV = useCallback((v) => { if (v >= savedVRef.current) { savedVRef.current = v; setSavedVState(v) } }, [])
  const scheduledVRef = useRef(-1)
  const [converting, setConverting] = useState(false)
  // Live co-editing (block documents): while 'live' or 'reconnecting' the
  // server saves the content, so autosave sends everything but the content.
  const [liveMode, setLiveMode] = useState('off')
  const liveModeRef = useRef('off')
  const liveContent = liveMode === 'live' || liveMode === 'reconnecting'
  const formRef = useRef(form)
  formRef.current = form
  const backupKeyOf = () => backupKey(saver.id, saver.requestId)

  const isContentSaved = useCallback(() => {
    try { return JSON.parse(savedSnapRef.current).content === (formRef.current.content || '') } catch { return false }
  }, [])
  const onLiveMode = useCallback((next, info = {}) => {
    const prev = liveModeRef.current
    if (prev === next) return
    liveModeRef.current = next
    const wasManaged = prev === 'live' || prev === 'reconnecting'
    const managed = next === 'live' || next === 'reconnecting'
    if (managed !== wasManaged) {
      // Keep the saved snapshot comparable: entering a session drops the
      // content from it; leaving one cleanly marks what the server holds as
      // saved, so only edits it has not seen go out through autosave.
      try {
        const snap = JSON.parse(savedSnapRef.current)
        snap.content = !managed && (prev === 'live' || info.contentSynced) ? (formRef.current.content || '') : null
        savedSnapRef.current = JSON.stringify(snap)
      } catch { /* nothing saved yet */ }
    }
    setLiveMode(next)
  }, [])

  // Every author edit goes through edit(), which bumps the counter.
  const edit = useCallback((fn) => setForm(f => ({ ...fn(f), _v: (f._v || 0) + 1 })), [])
  const set = useCallback((k, v) => edit(f => ({ ...f, [k]: v })), [edit])
  const setContent = useCallback((v) => edit(f => ({ ...f, content: v })), [edit])
  const setSheet = useCallback((v) => edit(f => ({ ...f, sheet: v })), [edit])
  const changeType = (type) => {
    edit(f => {
      const content = convertContent(f.content, f.content_type, type)
      return { ...f, content_type: type, content, ...(type === 'csv' && !content.trim() ? { content: BLANK_SHEET.content } : {}) }
    })
    setTab('edit')
  }

  const debouncedContent = useDebounce(form.content, 400)

  // ── Reseed from a server copy (open, "load theirs", restore) ─────────────
  const hydrate = useCallback((p) => {
    const next = { ...formOf(p), _v: (formRef.current._v || 0) + 1 }
    baseMetaRef.current = p.metadata || {}
    savedSnapRef.current = snapOf(next)
    setSavedV(next._v)
    setForm(next)
    setAppearance({ icon: p.icon || '', cover: p.cover || '' })
    setIsPublished(!!p.is_published)
    setHasUnpublished(!!p.has_unpublished_changes)
  }, [setSavedV])

  // The link follows the title. On open, a link that no longer matches the
  // title (an "untitled" link from a page renamed elsewhere) catches up.
  const titleSeenRef = useRef(null)
  useEffect(() => {
    if (slugManual) return
    const want = form.title.trim() ? slugify(form.title) : ''
    if (!want) return
    if (titleSeenRef.current === null) {
      titleSeenRef.current = form.title
      if (form.slug && (form.slug === want || form.slug.startsWith(`${want}-`))) return
    }
    if (form.slug !== want) set('slug', want)
  }, [form.title, slugManual]) // eslint-disable-line react-hooks/exhaustive-deps
  const editSlug = (v) => { setSlugManual(true); set('slug', v) }

  const debouncedSlug = useDebounce(form.slug, 500)
  useEffect(() => {
    if (!debouncedSlug || !shareOpen) { if (!debouncedSlug) setSlugStatus(null); return }
    let cancelled = false
    api.pages.slugCheck(debouncedSlug, currentId || undefined)
      .then(r => { if (!cancelled) setSlugStatus(r) })
      .catch(() => { if (!cancelled) setSlugStatus(null) })
    return () => { cancelled = true }
  }, [debouncedSlug, currentId, shareOpen])

  // ── Saving ────────────────────────────────────────────────────────────────
  const payloadOf = (f, live = liveContent) => ({
    title:        f.title,
    content_type: f.content_type,
    content:      live ? undefined : f.content,
    slug:         f.slug || undefined,
    metadata:     metadataOf(f),
    expires_at:   f.expires_at || '',
  })
  const dirty = (form._v || 0) !== savedV && !!form.title.trim()

  // Wire the queue's callbacks to this render (the queue itself is stable).
  saver.listen({
    onStatus: (s) => { if (mountedRef.current) setSaveState(s) },
    onConflict: (e) => { if (mountedRef.current) setConflict(e) },
    onSaved: (saved, job) => {
      if (!saved) return
      const wasNew = !currentId && saved.id
      if (job?.snap) {
        let snap = job.snap
        // The server may adjust the link (taken, or tidied): adopt its version.
        if (saved.slug && job.payload?.slug && saved.slug !== job.payload.slug) {
          try { const s = JSON.parse(snap); s.slug = saved.slug; snap = JSON.stringify(s) } catch { /* keep */ }
          if (mountedRef.current) setForm(f => (f.slug === job.payload.slug ? { ...f, slug: saved.slug } : f))
        }
        savedSnapRef.current = snap
        if (job.v != null) {
          if (mountedRef.current) setSavedV(job.v)
          if (job.v === (formRef.current._v || 0)) clearBackup(backupKeyOf())
        }
      }
      if (wasNew) {
        moveBackup(backupKey(null, saver.requestId), backupKey(saved.id))
        if (mountedRef.current) setCurrentId(saved.id)
        onCreated?.(saved)
      }
      if (typeof saved.has_unpublished_changes === 'boolean' && mountedRef.current) setHasUnpublished(saved.has_unpublished_changes)
      else if (saved.is_published && mountedRef.current) setHasUnpublished(true)
      onSaved?.(saved)
    },
  })

  // Queue a save of form f if it holds anything the server does not. The
  // document is serialised here, once per pause in typing, not per keystroke.
  const queueSave = (f) => {
    const v = f._v || 0
    if (v === savedVRef.current) return
    if (v === scheduledVRef.current && saver.busy) return   // already on its way
    if (!f.title.trim() || saver.blocked) return              // a page needs a title to be kept
    const live = liveModeRef.current === 'live' || liveModeRef.current === 'reconnecting'
    const snap = snapOf(f, live)
    if (snap === savedSnapRef.current) { setSavedV(v); return } // changed and changed back
    const payload = payloadOf(f, live)
    writeBackup(backupKeyOf(), payload)
    scheduledVRef.current = v
    saver.schedule({ payload, snap, v, useBase: !live })
  }

  const debouncedForm = useDebounce(form, 1200)
  useEffect(() => { queueSave(debouncedForm) }, [debouncedForm, liveContent]) // eslint-disable-line react-hooks/exhaustive-deps

  // Send whatever has not gone out yet, without waiting for the debounce.
  const saveNow = useCallback(() => {
    queueSave(formRef.current)
    return saver.flush()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Offer this device's copy when it is newer than the server's.
  useEffect(() => {
    dropLegacyBackup()
    if (!page?.id) return
    let live = true
    backupToOffer(page).then(b => {
    if (!b || !live) return
    confirm({
      title: 'Restore unsaved changes',
      message: `This device has changes to “${page.title || 'Untitled'}” from ${formatIst(new Date(b.ts).toISOString())} that were not saved. Restore them?`,
      confirmLabel: 'Restore changes',
      cancelLabel: 'Discard',
      tone: 'default',
    }).then(ok => {
      if (!ok) { clearBackup(backupKey(page.id)); return }
      edit(f => ({
        ...f,
        ...(b.title != null ? { title: b.title } : {}),
        ...(b.content != null ? { content: b.content } : {}),
        ...(b.metadata?.sheet ? { sheet: b.metadata.sheet } : {}),
      }))
      setDocEpoch(n => n + 1)
    })
    })
    return () => { live = false }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Leaving with work unsaved: save it (the queue keeps going after this
  // editor is gone), and warn before the tab itself is closed.
  useEffect(() => {
    mountedRef.current = true
    const onBeforeUnload = (e) => {
      const f = formRef.current
      const unsaved = (f._v || 0) !== savedVRef.current && f.title.trim()
      if (!unsaved && !saver.busy) return
      if (unsaved && saver.id && !saver.blocked) {
        const live = liveModeRef.current === 'live' || liveModeRef.current === 'reconnecting'
        const payload = payloadOf(f, live)
        writeBackup(backupKeyOf(), payload)
        api.pages.update(saver.id, { ...payload, ...(saver.base && !live ? { base_updated_at: saver.base } : {}) }, { keepalive: true }).catch(() => {})
      }
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      mountedRef.current = false
      saveNow()
      saver.detach()
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Ctrl/Cmd+S saves now rather than opening the browser's Save dialog.
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault()
        saveNow()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [saveNow])

  // The tree renames the open page through the editor, so the two never race.
  useEffect(() => {
    if (!editorApi) return
    editorApi.current = { get id() { return saver.id }, setTitle: (t) => set('title', t) }
    return () => { if (editorApi.current?.setTitle) editorApi.current = null }
  }, [editorApi, set, saver])

  // ── Conflicts ─────────────────────────────────────────────────────────────
  const keepMine = async () => {
    setConflictBusy(true)
    try {
      const fresh = await api.pages.get(saver.id)
      saver.resolveConflict('mine', fresh?.updated_at)
      setConflict(null)
    } catch (e) { setError(friendlyError(e)) } finally { setConflictBusy(false) }
  }
  const loadTheirs = async () => {
    if (!(await confirm({
      title: 'Load the latest version',
      message: 'Your edits since the last save are replaced by the version on the server. You can download them first from this banner.',
      confirmLabel: 'Load latest', tone: 'danger',
    }))) return
    setConflictBusy(true)
    try {
      const fresh = await api.pages.get(saver.id)
      saver.resolveConflict('theirs', fresh?.updated_at)
      hydrate(fresh)
      clearBackup(backupKeyOf())
      setDocEpoch(n => n + 1)
      setConflict(null)
    } catch (e) { setError(friendlyError(e)) } finally { setConflictBusy(false) }
  }
  const restoreFromTrash = async () => {
    try {
      await api.pageTree.restore(saver.id)
      saver.resolveConflict('mine', null)
      onToast?.('Restored from the trash')
    } catch (e) { setError(friendlyError(e)) }
  }
  const downloadCopy = () => downloadPageCopy(formRef.current)

  // ── Publishing ────────────────────────────────────────────────────────────
  const publish = async () => {
    if (publishingRef.current) return
    if (!form.title.trim()) { setError('Add a title before publishing.'); titleRef.current?.focus?.(); return }
    if (form.content.length > charLimit) { setError(friendlyError({ status: 413 })); return }
    publishingRef.current = true
    setPublishing(true); setError('')
    try {
      const ok = await saveNow()
      if (!ok || !saver.id) throw (saver.lastError || new Error('Could not save the page before publishing.'))
      const res = await api.pages.publish(saver.id, true)
      if (res?.updated_at) saver.setBase(res.updated_at)
      setIsPublished(true)
      setHasUnpublished(false)
      setSlugManual(true)
      setShareOpen(false)
      setNotice({ kind: 'published', slug: res?.slug || form.slug })
      onSaved?.(res)
    } catch (e) {
      setError(friendlyError(e, 'publish'))
    } finally {
      publishingRef.current = false
      setPublishing(false)
    }
  }
  const unpublish = async () => {
    if (publishingRef.current || !saver.id) return
    publishingRef.current = true
    setPublishing(true); setError('')
    try {
      const res = await api.pages.publish(saver.id, false)
      if (res?.updated_at) saver.setBase(res.updated_at)
      setIsPublished(false)
      setHasUnpublished(false)
      setNotice(null)
      onSaved?.(res)
      onToast?.('Unpublished. The link no longer opens.')
    } catch (e) { setError(friendlyError(e, 'publish')) }
    finally { publishingRef.current = false; setPublishing(false) }
  }
  const savePassword = async () => {
    const ok = await saveNow()
    if (!ok || !saver.id) throw new Error('Give the page a title so it is saved, then set a password.')
    const res = await api.pages.update(saver.id, {
      is_password_protected: form.is_password_protected,
      ...(form.is_password_protected && form.password ? { password: form.password } : {}),
      ...(saver.base ? { base_updated_at: saver.base } : {}),
    })
    if (res?.updated_at) saver.setBase(res.updated_at)
    set('password', '')
    onSaved?.(res)
  }
  const setLook = async (patch) => {
    if (!saver.id) return
    const prev = appearance
    setAppearance(a => ({ ...a, ...patch }))
    try {
      const res = await api.pageTree.appearance(saver.id, patch)
      onSaved?.({ id: saver.id, ...(res || {}), ...patch })
    } catch (e) { setAppearance(prev); onToast?.(friendlyError(e), false) }
  }

  // ── Closing ───────────────────────────────────────────────────────────────
  // A database row opened, left untitled and empty, is not kept.
  const rowCtx = ctx?.row_context
  const discardIfEmptyRow = async () => {
    const id = saver.id
    const row = rowCtx?.row
    const db = rowCtx?.database
    if (!id || !row || !db) return false
    const f = formRef.current
    if ((f.title || '').trim() && f.title.trim() !== 'Untitled') return false
    if (!isBlankContent(f.content, f.content_type)) return false
    const age = Date.now() - (Date.parse(row.created_at || '') || 0)
    if (!(age < 30 * 60 * 1000)) return false
    try {
      const now = await api.databases.rowContext(id)
      if (JSON.stringify(now?.row?.props || {}) !== JSON.stringify(row.props || {})) return false
      await api.databases.deleteRows(db.id, [id])
      return true
    } catch { return false }
  }
  const closingRef = useRef(false)
  const close = async () => {
    if (closingRef.current) return
    closingRef.current = true
    try {
      const discarded = rowCtx ? await discardIfEmptyRow() : false
      if (!discarded) saveNow()
      onClose?.({ discarded, returnTo: rowCtx?.database ? `/pages/${rowCtx.database.id}` : null })
    } finally { closingRef.current = false }
  }
  const openOther = (p, opts) => { saveNow(); onOpenPage?.(p, opts) }

  // ── Restoring a version ───────────────────────────────────────────────────
  const onRestore = (restoredPage, versionSheet, ver) => {
    const restoredCsv = (restoredPage.content_type || form.content_type) === 'csv'
    const p = { ...restoredPage, metadata: { ...(restoredPage.metadata || baseMetaRef.current), ...(restoredCsv ? { sheet: versionSheet } : {}) } }
    hydrate({ ...p, is_published: isPublished, has_unpublished_changes: isPublished || restoredPage.has_unpublished_changes })
    if (restoredPage.updated_at) saver.setBase(restoredPage.updated_at)
    clearBackup(backupKeyOf())
    setDocEpoch(n => n + 1)
    setTab('edit')
    setNotice({ kind: 'restored', text: `Restored v${ver?.version_num ?? ''}`.trim() })
    onSaved?.(restoredPage)
  }

  // Counted after typing pauses, not on every keystroke.
  const stats = useMemo(() => docStats(debouncedContent, form.content_type), [debouncedContent, form.content_type])
  const shareUrl = form.slug ? `${window.location.origin}/p/${form.slug}` : ''
  const isSpreadsheet = form.content_type === 'csv'
  const isHtml = form.content_type === 'html'
  const isMarkdown = form.content_type === 'markdown'
  const isDoc = form.content_type === 'doc'
  const isArtifact = form.content_type === 'artifact'
  const isDatabase = form.content_type === 'database'
  // Agent Studio reads Markdown; a document is converted only while it is open.
  const aiContent = useMemo(() => (!studioOpen ? '' : isDoc ? convertContent(debouncedContent, 'doc', 'markdown') : debouncedContent), [studioOpen, isDoc, debouncedContent])
  const canStudio = (isHtml || isMarkdown || isDoc) && hasPerm('module.ai.use')
  const canPreview = isMarkdown || isHtml || form.content_type === 'text'
  const canTemplates = !isArtifact && !isDatabase && !!(TEMPLATES[form.content_type] || isDoc)
  const nothingToPublish = isPublished && !hasUnpublished && !dirty

  const convertToBlocks = async () => {
    if (!(await confirm({
      title: 'Convert to blocks',
      message: 'This page becomes a block document: headings, lists, tables and images carry over. The Markdown version is saved in History first, so you can restore it at any time.',
      confirmLabel: 'Convert',
      tone: 'default',
    }))) return
    const next = { ...form, content_type: 'doc', content: serializeDoc(markdownToDoc(form.content)) }
    if (saver.id) {
      setConverting(true); setError('')
      try {
        await saver.flush()
        const saved = await api.pages.update(saver.id, { ...payloadOf(next, false), version_note: 'Before converting to blocks', ...(saver.base ? { base_updated_at: saver.base } : {}) })
        if (!saved || saved.detail || saved.error) throw new Error(saved?.detail || saved?.error?.message || saved?.error || 'Conversion failed')
        if (saved.updated_at) saver.setBase(saved.updated_at)
        savedSnapRef.current = snapOf(next)
        setSavedV(next._v || 0)
      } catch (e) {
        setError(friendlyError(e))
        return
      } finally { setConverting(false) }
      setForm(next)
    } else {
      edit(() => next)
    }
    setTab('edit')
    setShowTemplates(false)
  }

  const rowPanel = currentId && !isDatabase && rowCtx ? <RowPropertiesPanel pageId={currentId} onOpenDatabase={p=>openOther(p)} /> : null

  const placeholders = {
    doc: '',
    markdown: '# Start writing…\n\nUse the toolbar above for formatting, or write markdown directly.',
    html: '<!DOCTYPE html>\n<html><head>…</head><body>…</body></html>',
    text: 'Start typing your plain text content…',
  }

  const s = saveState?.state
  const failing = (s === 'retrying' && (saveState?.failures || 0) >= 3) || s === 'error'
  const heading = (
    <PageHeading icon={appearance.icon} cover={appearance.cover} title={form.title} canEdit={!!currentId}
      onChange={setLook} isMobile={isMobile} />
  )

  const typeMenu = (
    <>
      <MenuLabel>Page type</MenuLabel>
      {isDatabase
        ? <MenuItem icon={Database} label="Database" checked disabled />
        : CONTENT_TYPES.map(t => (
          <MenuItem key={t.value} icon={TYPE_ICONS[t.value]} label={t.label} checked={form.content_type === t.value}
            onClick={() => changeType(t.value)} />
        ))}
    </>
  )
  const menu = (
    <EditorMenu>
      {isMobile && <MenuItem icon={Share2} label="Share and settings…" onClick={() => setShareOpen(true)} />}
      {canStudio && <MenuItem icon={Sparkles} label={studioOpen ? 'Hide Agent Studio' : 'Agent Studio'} onClick={() => setStudioOpen(o => !o)} />}
      {canTemplates && <MenuItem icon={LayoutTemplate} label={showTemplates ? 'Hide templates' : 'Templates'} onClick={() => setShowTemplates(o => !o)} />}
      {canPreview && <MenuItem icon={Eye} label={tab === 'preview' ? 'Back to editing' : 'Preview'} onClick={() => setTab(t => t === 'preview' ? 'edit' : 'preview')} />}
      {!isDatabase && <MenuItem icon={History} label={tab === 'history' ? 'Back to editing' : 'Version history'} onClick={() => setTab(t => t === 'history' ? 'edit' : 'history')} />}
      {isMarkdown && <MenuItem icon={Blocks} label={converting ? 'Converting…' : 'Convert to blocks'} onClick={convertToBlocks} disabled={converting} />}
      {isDoc && !isMobile && <MenuItem icon={form.full_width ? Minimize2 : Maximize2} label={form.full_width ? 'Reading width' : 'Full width'} onClick={() => set('full_width', !form.full_width)} />}
      {!isMobile && <MenuItem icon={fullscreen ? Minimize2 : Maximize2} label={fullscreen ? 'Exit full screen' : 'Full screen'} onClick={() => setFullscreen(f => !f)} />}
      {currentId && <MenuItem icon={ExternalLink} label="Open in new tab" onClick={() => window.open(`/pages/${currentId}`, '_blank', 'noopener')} />}
      {!isDatabase && typeMenu}
      {currentId && onTrash && (<><MenuSep /><MenuItem icon={Trash2} label="Move to trash" danger onClick={() => { saver.cancelPending(); onTrash({ id: currentId, title: form.title }) }} /></>)}
    </EditorMenu>
  )

  const publishBtn = (
    <button type="button" onClick={publish} disabled={publishing || nothingToPublish}
      title={nothingToPublish ? 'Everything is published' : isPublished ? 'Publish your latest changes' : 'Publish this page to its link'}
      style={{ ...btnPrimary, padding:isMobile ? '7px 12px' : '7px 14px', flexShrink:0, whiteSpace:'nowrap', opacity:nothingToPublish ? 0.55 : 1 }}>
      {publishing ? 'Publishing…' : isPublished ? 'Update' : 'Publish'}
    </button>
  )

  const shell = fullscreen
    ? { position:'fixed', inset:0, height:'100dvh', zIndex:2000, paddingTop:'env(safe-area-inset-top, 0px)', boxSizing:'border-box' }
    : { position:'relative', height:'100%' }

  const body = (
    <div ref={editorRootRef} className="ft-page-editor" data-fullscreen={fullscreen || undefined}
      tabIndex={fullscreen ? -1 : undefined} role={fullscreen ? 'region' : undefined} aria-label={fullscreen ? 'Editor, full screen' : undefined}
      style={{ ...shell, display:'flex', flexDirection:'column', minHeight:0, background:'var(--bg-base)' }}>

      {/* Top bar: where the page is, whether it is saved and live, and the
          actions. Nothing about publishing settings sits above the editor. */}
      <div style={{ display:'flex', alignItems:'center', gap:isMobile ? 4 : 8, padding:isMobile ? '6px 8px 6px 4px' : '8px 14px 8px 10px', borderBottom:'1px solid var(--border)', flexShrink:0, minHeight:48, boxSizing:'border-box', background:'var(--bg-base)' }}>
        <button type="button" onClick={close} aria-label={returnLabel ? `Back to ${returnLabel}` : 'Close editor'} title={returnLabel ? `Back to ${returnLabel}` : 'Close'}
          style={{ ...btnGhost, padding:'6px 8px', display:'inline-flex', alignItems:'center', gap:4, flexShrink:0 }}>
          <ArrowLeft size={16} />{!isMobile && <span data-docked-hide style={{ fontSize:12.5 }}>{returnLabel || 'Pages'}</span>}
        </button>
        <div style={{ flex:1, minWidth:0, display:'flex', alignItems:'center' }}>
          {isMobile
            ? <span style={{ fontSize:14, fontWeight:600, color:'var(--text-2)', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', padding:'0 4px' }}>{form.title || 'Untitled'}</span>
            : <PageBreadcrumbs pageId={currentId} crumbs={ctx?.breadcrumbs} title={form.title} onOpen={p => openOther(p)} inline />}
        </div>
        <SaveIndicator state={saveState} dirty={dirty} isMobile={isMobile} />
        {currentId && !isMobile && <span data-docked-hide style={{ display:'inline-flex' }}><PublishChip isPublished={isPublished} hasUnpublished={hasUnpublished || (isPublished && dirty)} /></span>}
        {currentId && <CommentsToggle pageId={currentId} compact={isMobile} />}
        {!isMobile && (
          <button ref={shareBtnRef} type="button" onClick={() => setShareOpen(o => !o)} aria-expanded={shareOpen} aria-haspopup="dialog"
            style={{ ...btnSecondary, padding:'7px 12px', display:'inline-flex', alignItems:'center', gap:6, flexShrink:0 }}>
            <Share2 size={14} /> Share
            {pendingRequests > 0 && (
              <span aria-label={`${pendingRequests} access request${pendingRequests === 1 ? '' : 's'} waiting`}
                style={{ minWidth:18, height:18, padding:'0 5px', borderRadius:999, background:'var(--fin-negative)', color:'#fff', fontSize:10.5, fontWeight:700, display:'inline-grid', placeItems:'center' }}>{pendingRequests}</span>
            )}
          </button>
        )}
        {publishBtn}
        {menu}
      </div>

      {/* What needs the author's attention, one line each. */}
      {conflict && (
        <Banner tone="error" actions={<>
          <button type="button" style={bannerBtn} disabled={conflictBusy} onClick={keepMine}>Keep my version</button>
          <button type="button" style={bannerBtn} disabled={conflictBusy} onClick={loadTheirs}>Load latest</button>
          <button type="button" style={bannerBtn} onClick={downloadCopy}><Download size={12} /> Download my copy</button>
        </>}>
          {friendlyError(conflict)} Your text is still here.
        </Banner>
      )}
      {s === 'trashed' && (
        <Banner tone="error" actions={<button type="button" style={bannerBtn} onClick={restoreFromTrash}>Restore page</button>}>
          {friendlyError(saveState.error)}
        </Banner>
      )}
      {failing && !conflict && (
        <Banner tone={s === 'error' ? 'error' : 'warn'} actions={<>
          {s === 'retrying' && <button type="button" style={bannerBtn} onClick={() => saver.retryNow()}>Retry now</button>}
          <button type="button" style={bannerBtn} onClick={downloadCopy}><Download size={12} /> Download a copy</button>
        </>}>
          {friendlyError(saveState?.error)}
        </Banner>
      )}
      {error && (
        <Banner tone="error" actions={<button type="button" style={bannerBtn} onClick={() => setError('')}>Dismiss</button>}>{error}</Banner>
      )}
      {notice?.kind === 'published' && (
        <Banner tone="ok" actions={<>
          <CopyLinkButton page={{ slug: notice.slug, is_published: true }} onCopied={() => onToast?.('Link copied')} />
          <a href={`/p/${notice.slug}`} target="_blank" rel="noopener noreferrer" style={bannerBtn}><ExternalLink size={12} /> View</a>
          <button type="button" aria-label="Dismiss" style={{ ...bannerBtn, border:'none' }} onClick={() => setNotice(null)}><X size={13} /></button>
        </>}>
          Published · <span style={{ fontFamily:'monospace' }}>/p/{notice.slug}</span>
        </Banner>
      )}
      {notice?.kind === 'restored' && (
        <Banner tone="ok" actions={<button type="button" aria-label="Dismiss" style={{ ...bannerBtn, border:'none' }} onClick={() => setNotice(null)}><X size={13} /></button>}>
          {notice.text}. {isPublished ? 'Update to publish it.' : ''}
        </Banner>
      )}
      {tab !== 'edit' && (
        <div style={{ display:'flex', alignItems:'center', gap:8, padding:'6px 16px', fontSize:12.5, color:'var(--text-2)', background:'var(--card-bg)', borderBottom:'1px solid var(--border)', flexShrink:0 }}>
          {tab === 'history' ? <History size={13} /> : <Eye size={13} />}
          <span style={{ fontWeight:600 }}>{tab === 'history' ? 'Version history' : 'Preview'}</span>
          <button type="button" onClick={() => setTab('edit')} style={{ ...btnGhost, marginLeft:'auto', fontSize:12, padding:'3px 10px', color:'var(--accent)' }}>Back to editing</button>
        </div>
      )}

      {/* Agent Studio, opened from the menu. The server refuses page
          generation without module.ai.use, so it is offered only with it. */}
      {canStudio && tab === 'edit' && (
        <AiComposer
          open={studioOpen}
          onOpenChange={setStudioOpen}
          contentType={isDoc ? 'markdown' : form.content_type}
          content={aiContent}
          isMobile={isMobile}
          onApply={c=>{ setContent(isDoc ? convertContent(c, 'markdown', 'doc') : c); setShowTemplates(false); setDocEpoch(n => n + 1) }}
        />
      )}
      {showTemplates && tab === 'edit' && canTemplates && (
        <TemplatePicker contentType={form.content_type} onSelect={t=>{
          edit(f => ({ ...f, content:t.content, ...(f.content_type === 'csv' ? { sheet:t.sheet } : {}) }))
          setShowTemplates(false)
          setDocEpoch(n => n + 1)
        }} />
      )}

      {/* Title row for everything but block documents (which carry their own). */}
      {!isDoc && tab === 'edit' && (
        <div style={{ display:'flex', alignItems:'center', gap:8, padding:isMobile ? '8px 12px' : '10px 20px', borderBottom:'1px solid var(--border)', flexShrink:0, background:'var(--card-bg)' }}>
          {currentId && !isDatabase && (
            <PageHeadingIcon icon={appearance.icon} title={form.title} onPick={icon => setLook({ icon })} />
          )}
          {isDatabase && appearance.icon && <span aria-hidden="true" style={{ fontSize:20 }}>{appearance.icon}</span>}
          <input ref={titleRef} aria-label="Page title" placeholder="Page title…" value={form.title}
            onChange={e=>set('title', e.target.value)}
            onKeyDown={e=>{ if (e.key === 'Enter') { e.preventDefault(); textareaRef.current?.focus() } }}
            style={{ flex:1, minWidth:0, fontSize:isMobile ? 18 : 20, fontWeight:700, border:'none', outline:'none', background:'transparent', color:'var(--text-1)', padding:'2px 0' }} />
          {stats.label && !isMobile && <span style={{ fontSize:11.5, color:'var(--text-3)', whiteSpace:'nowrap' }}>{stats.label}{stats.readTime !== '—' ? ` · ${stats.readTime}` : ''}</span>}
        </div>
      )}

      {isMarkdown && tab === 'edit' && (
        <MarkdownToolbar textareaRef={textareaRef} value={form.content} onChange={setContent} isMobile={isMobile} />
      )}
      {isHtml && tab === 'edit' && (
        <div style={{ display:'flex', gap:1, padding:'6px 8px', background:'var(--card-bg)', borderBottom:'1px solid var(--border)', alignItems:'center', flexShrink:0 }}>
          <ImportHtmlButton value={form.content} onChange={c=>{ setContent(c); setShowTemplates(false) }}
            onTitle={t=>{ if (!form.title.trim() && t) set('title', t) }} label={isMobile ? '📄 Upload HTML' : '📄 Upload HTML file'} />
          <AssetButton textareaRef={textareaRef} value={form.content} onChange={setContent} format={formatAssetHtml} label={isMobile ? '📎 Insert image' : '📎 Insert image / file'} />
        </div>
      )}
      {(isMarkdown || isHtml) && tab === 'edit' && (
        <AttachmentsBar content={debouncedContent} onChange={setContent} />
      )}

      {/* Content area */}
      <div style={{ flex:1, overflow:'hidden', display:'flex', flexDirection:'column', minHeight:0 }}>
        {rowPanel && tab === 'edit' && !isDoc && <div style={{ padding:isMobile?'8px 14px 0':'10px 20px 0', flexShrink:0, maxHeight:'40%', overflowY:'auto' }}>{rowPanel}</div>}
        {tab === 'history' ? (
          <VersionHistoryPanel
            pageId={currentId}
            currentContent={form.content}
            currentContentType={form.content_type}
            beforeRestore={() => saveNow()}
            onRestore={onRestore}
          />
        ) : isDatabase ? (
          <div style={{ flex:1, overflow:'auto', padding:isMobile?'8px 12px':'8px 20px' }}>
            {currentId ? (
              <Suspense fallback={<div style={{ color:'var(--text-3)', fontSize:14, padding:20 }}>Loading database…</div>}>
                <DatabaseView pageId={currentId} isMobile={isMobile}
                  onOpenRow={row=>openOther(row, { returnTo: `/pages/${currentId}`, returnLabel: form.title || 'database' })} />
              </Suspense>
            ) : <div style={{ color:'var(--text-2)', fontSize:13, padding:20 }}>Create databases with the New database button.</div>}
          </div>
        ) : isArtifact ? (
          <Suspense fallback={<div style={{ color:'var(--text-3)', fontSize:14, padding:20 }}>Loading artifact editor…</div>}>
          <ArtifactStudio
            content={form.content}
            onChange={setContent}
            onTitle={t=>edit(f => f.title.trim() ? f : { ...f, title:t })}
            pageId={currentId}
            title={form.title}
            canUseAi={hasPerm('module.ai.use')}
            isMobile={isMobile}
            shareUrl={shareUrl}
            isPublished={isPublished}
            onShare={() => setShareOpen(true)}
            onCopied={() => onToast?.('Link copied')}
          />
          </Suspense>
        ) : isSpreadsheet ? (
          <Suspense fallback={<div style={{ color:'var(--text-3)', fontSize:14, padding:20 }}>Loading spreadsheet…</div>}>
            <SheetEditor value={form.content} onChange={setContent} meta={form.sheet} onMetaChange={setSheet}
              fileName={form.title || form.slug} />
          </Suspense>
        ) : isDoc && tab === 'edit' ? (
          <DocCanvas key={docEpoch} form={form} set={set} setContent={setContent} isMobile={isMobile} stats={stats} belowTitle={rowPanel}
            pageId={currentId} onLiveMode={onLiveMode} isContentSaved={isContentSaved} heading={heading} titleRef={titleRef} />
        ) : tab === 'edit' ? (
          <textarea
            ref={textareaRef}
            aria-label="Page content"
            style={{ flex:1, width:'100%', padding:isMobile?'14px':'20px 24px', fontFamily:isMarkdown?'-apple-system,sans-serif':'ui-monospace,monospace', fontSize:isMarkdown?15:13, lineHeight:isMarkdown?1.8:1.65, background:'var(--bg-base)', color:'var(--text-1)', border:'none', outline:'none', resize:'none', boxSizing:'border-box', overflowY:'auto' }}
            placeholder={placeholders[form.content_type]}
            value={form.content}
            onChange={e=>setContent(e.target.value)}
            spellCheck={isMarkdown}
          />
        ) : (
          <div style={{ flex:1, overflow:'auto', background:isDoc ? 'var(--card-bg)' : '#fff', borderTop:'1px solid var(--border)' }}>
            <ContentPreview contentType={form.content_type} content={form.content} />
          </div>
        )}
      </div>
      {currentId && tab === 'edit' && !isDatabase && !isSpreadsheet && (!isArtifact || ctx?.children?.length > 0) && (
        <SubPagesList pageId={currentId} initial={ctx?.children} onOpen={p=>openOther(p)}
          onAdd={!isArtifact && onCreateChild ? (id=>{ saveNow(); onCreateChild(id) }) : undefined} />
      )}

      <SharePopover open={shareOpen} anchorRef={shareBtnRef} onClose={() => setShareOpen(false)} isMobile={isMobile}
        form={form} set={set} onSlugEdit={editSlug} slugStatus={slugStatus} folders={folders} shareUrl={shareUrl}
        isPublished={isPublished} hasUnpublished={hasUnpublished || (isPublished && dirty)} canPublish={!!form.title.trim()}
        busy={publishing} onPublish={publish} onUnpublish={unpublish} onSavePassword={savePassword}
        onCopied={() => onToast?.('Link copied')}
        collectsData={isArtifact && /fintrack\.db\b/.test(form.content || '')}
        pageId={currentId} openRequests={openRequests} onPendingRequests={setPendingRequests} />
    </div>
  )
  return fullscreen ? <Overlay>{body}</Overlay> : body
}

// The icon button beside a title row (types without the document canvas).
function PageHeadingIcon({ icon, title, onPick }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" aria-label={icon ? 'Change icon' : 'Add icon'} title={icon ? 'Change icon' : 'Add icon'} onClick={() => setOpen(true)}
        style={{ all:'unset', cursor:'pointer', width:30, height:30, display:'inline-flex', alignItems:'center', justifyContent:'center', borderRadius:8, fontSize:20, color:'var(--text-3)', flexShrink:0 }}>
        {icon || <Smile size={16} />}
      </button>
      <IconPicker open={open} title={title} current={icon} onPick={e => { setOpen(false); onPick(e) }} onClose={() => setOpen(false)} />
    </>
  )
}

const TYPE_ICONS = { doc: FileText, markdown: Hash, html: FileCode2, artifact: Puzzle, csv: Table2, text: Type }

// ---------------------------------------------------------------------------
// Page Card (mobile)
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Desktop table row
// ---------------------------------------------------------------------------
const UNFILED = '\u0000unfiled'

// Small labels under a page's title: its folder, when its link expires, and
// whether its code is protected.
function PageTags({ page, onFolder }) {
  const folder = page.metadata?.folder
  const protect = page.metadata?.protect_source
  const exp = page.expires_at
  if (!folder && !protect && !exp) return null
  const expired = exp && msUntil(exp) <= 0
  const tag = { display:'inline-flex', alignItems:'center', gap:3, fontSize:10, fontWeight:600, padding:'1px 6px', borderRadius:5, border:'1px solid var(--border)', background:'var(--bg-base)', color:'var(--text-2)', whiteSpace:'nowrap' }
  return (
    <div style={{ display:'flex', gap:4, flexWrap:'wrap', alignItems:'center', marginTop:3 }}>
      {folder && (
        <button type="button" onClick={()=>onFolder?.(folder)} title="Show this folder" style={{ ...tag, cursor:'pointer' }}>
          <Folder size={10} /> {folder}
        </button>
      )}
      {/* An expired link is already flagged by the status pill. */}
      {exp && !expired && (
        <span style={tag} title={`Link expires ${formatIst(exp)}`}>
          <Timer size={10} /> {countdown(exp)}
        </span>
      )}
      {protect && <span style={tag} title="Code protection is on"><ShieldCheck size={10} /> Protected</span>}
    </div>
  )
}

// Move a page into a folder (or out of one) without opening the editor.
function FolderModal({ page, folders, onClose, onSave }) {
  const [value, setValue] = useState(page?.metadata?.folder || '')
  const [saving, setSaving] = useState(false)
  const submit = async (e) => {
    e?.preventDefault()
    setSaving(true)
    try { await onSave(page, value.trim().slice(0, 80)) } finally { setSaving(false) }
  }
  return (
    <Modal open={!!page} onClose={onClose} title="Move to folder" subtitle={page?.title} width={400}
      footer={<>
        <button className="btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn-primary" onClick={submit} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
      </>}>
      <form onSubmit={submit}>
        <label style={labelStyle} htmlFor="ft-move-folder">Folder name</label>
        <input id="ft-move-folder" autoFocus list="ft-move-folders" style={inputStyle} value={value}
          placeholder="Leave empty for no folder" onChange={e=>setValue(e.target.value)} />
        <datalist id="ft-move-folders">{folders.map(f=><option key={f} value={f} />)}</datalist>
        {folders.length > 0 && (
          <div style={{ display:'flex', gap:6, flexWrap:'wrap', marginTop:10 }}>
            {folders.map(f=>(
              <button key={f} type="button" onClick={()=>setValue(f)}
                style={{ ...btnTiny, display:'inline-flex', alignItems:'center', gap:4, borderColor:value===f?'var(--accent)':'var(--border)' }}>
                <Folder size={11} /> {f}
              </button>
            ))}
          </div>
        )}
      </form>
    </Modal>
  )
}

const DATE_IST = new Intl.DateTimeFormat('en-IN', { timeZone:'Asia/Kolkata', day:'numeric', month:'short', year:'numeric' })

// "just now", "12m ago", "3h ago", "yesterday", "5d ago", then a date.
function relTime(iso) {
  if (!iso) return '—'
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return '—'
  const m = Math.round((Date.now() - t) / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.round(h / 24)
  if (d === 1) return 'yesterday'
  if (d < 7) return `${d}d ago`
  return DATE_IST.format(new Date(iso))
}

// The less frequent actions for a page, behind one "⋯" button so each row
// carries three clear actions instead of seven. Rendered into <body> so a row
// near the bottom of a scrolling table never clips it.
function RowMenu({ page, onPublish, onShare, onAnalytics, onDelete, onClone, onMove, cloning }) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState(null)
  const btnRef = useRef(null)
  const menuRef = useRef(null)
  const place = () => {
    const r = btnRef.current?.getBoundingClientRect()
    if (!r) return
    const w = 210, h = 290
    const left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))
    const top = r.bottom + h + 8 > window.innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4
    setPos({ left, top })
  }
  useEffect(() => {
    if (!open) return
    const onDown = (e) => { if (!menuRef.current?.contains(e.target) && !btnRef.current?.contains(e.target)) setOpen(false) }
    const onKey = (e) => { if (e.key === 'Escape') { setOpen(false); btnRef.current?.focus() } }
    const onScroll = () => setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onScroll)
    window.addEventListener('scroll', onScroll, true)
    setTimeout(() => menuRef.current?.querySelector('button')?.focus(), 0)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open])
  const run = (fn) => () => { setOpen(false); fn(page) }
  const item = (Icon, label, onClick, opts = {}) => (
    <button type="button" role="menuitem" onClick={onClick} disabled={opts.disabled}
      style={{ display:'flex', alignItems:'center', gap:10, width:'100%', minHeight:36, padding:'8px 12px', border:'none', background:'transparent', textAlign:'left', fontSize:13, fontWeight:500, cursor:'pointer', borderRadius:7, color:opts.danger?'var(--fin-negative)':'var(--text-1)' }}
      onMouseEnter={e=>e.currentTarget.style.background=opts.danger?'var(--fin-neg-bg)':'var(--bg-base)'}
      onMouseLeave={e=>e.currentTarget.style.background='transparent'}>
      <Icon size={14} strokeWidth={1.9} style={{ flexShrink:0, opacity:0.8 }} /> {label}
    </button>
  )
  return (
    <>
      <button ref={btnRef} type="button" aria-haspopup="menu" aria-expanded={open} aria-label={`More actions for ${page.title || 'page'}`} title="More actions"
        onClick={()=>{ if (!open) place(); setOpen(o=>!o) }}
        style={{ ...btnTiny, padding:'6px 8px', borderRadius:8, color:'var(--text-2)', display:'inline-flex', alignItems:'center', background:open?'var(--bg-base)':'var(--card-bg)' }}>
        <MoreHorizontal size={15} />
      </button>
      {open && pos && createPortal(
        <div ref={menuRef} role="menu" aria-label="Page actions" className="app-menu app-pop"
          style={{ position:'fixed', left:pos.left, top:pos.top, width:210, zIndex:3000, border:'1px solid var(--border)', borderRadius:12, boxShadow:'0 12px 32px rgba(0,0,0,0.16)', padding:5 }}>
          {item(page.is_published ? EyeOff : Globe, page.is_published ? 'Unpublish' : 'Publish', run(onPublish))}
          {page.is_published && item(Share2, 'Share…', run(onShare))}
          {item(BarChart2, 'Views & analytics', run(onAnalytics))}
          {item(Copy, cloning===page.id ? 'Duplicating…' : 'Duplicate as draft', run(onClone), { disabled: cloning===page.id })}
          {item(FolderInput, 'Move to folder…', run(onMove))}
          <div style={{ height:1, background:'var(--border)', margin:'4px 6px' }} />
          {item(Trash2, 'Move to trash', run(onDelete), { danger:true })}
        </div>,
        document.body,
      )}
    </>
  )
}

function CopyLinkButton({ page, onCopied, compact }) {
  const [done, setDone] = useState(false)
  const copy = () => {
    const url = `${window.location.origin}/p/${page.slug}`
    const ok = () => { setDone(true); onCopied?.(); setTimeout(()=>setDone(false), 1500) }
    navigator.clipboard?.writeText(url).then(ok).catch(()=>{})
  }
  return (
    <button type="button" onClick={copy} disabled={!page.is_published}
      title={page.is_published ? 'Copy public link' : 'Publish the page to get a link'}
      style={{ ...btnTiny, padding:compact?'7px 9px':'6px 10px', borderRadius:8, display:'inline-flex', alignItems:'center', gap:5, fontSize:12, color:done?'var(--fin-positive)':'var(--text-1)', opacity:page.is_published?1:0.45, cursor:page.is_published?'pointer':'not-allowed' }}>
      {done ? <Check size={13} /> : <Link2 size={13} />}{!compact && (done ? 'Copied' : 'Copy link')}
    </button>
  )
}

function StatusPill({ page }) {
  const expired = page.expires_at && msUntil(page.expires_at) <= 0
  const s = expired ? { label:'Expired', bg:'var(--fin-neg-bg)', fg:'var(--fin-negative)', dot:'var(--fin-negative)' }
    : page.is_published && page.has_unpublished_changes ? { label:'Live · unpublished changes', bg:'var(--fin-warn-bg)', fg:'var(--fin-warning)', dot:'var(--fin-warning)' }
    : page.is_published ? { label:'Live', bg:'var(--fin-pos-bg)', fg:'var(--fin-positive)', dot:'var(--fin-positive)' }
    : { label:'Draft', bg:'var(--bg-base)', fg:'var(--text-2)', dot:'var(--text-3)' }
  return (
    <span style={{ display:'inline-flex', alignItems:'center', gap:6, padding:'3px 10px', borderRadius:999, fontSize:12, fontWeight:600, background:s.bg, color:s.fg, whiteSpace:'nowrap' }}>
      <span style={{ width:6, height:6, borderRadius:'50%', background:s.dot }} />{s.label}
    </span>
  )
}

const PageRow = memo(function PageRow({ page, idx, total, onEdit, onPublish, onShare, onAnalytics, onDelete, onClone, onMove, onFolder, onCopied, openingId, cloning }) {
  const [hover, setHover] = useState(false)
  const cell = { padding:'14px 16px', verticalAlign:'middle' }
  return (
    <tr
      onMouseEnter={()=>setHover(true)} onMouseLeave={()=>setHover(false)}
      style={{ borderBottom:idx<total-1?'1px solid var(--border)':'none', background:hover?'var(--bg-base)':'transparent', transition:'background 0.12s' }}
    >
      <td style={{ ...cell, maxWidth:0, width:'46%' }}>
        <div style={{ display:'flex', alignItems:'center', gap:12, minWidth:0 }}>
          <div title={page.content_type} style={{ width:36, height:36, borderRadius:9, background:'var(--bg-base)', border:'1px solid var(--border)', display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0, color:'var(--text-2)' }}>
            <TypeIcon type={page.content_type} size={15} />
          </div>
          <div style={{ minWidth:0 }}>
            <button type="button" onClick={()=>onEdit(page)} title="Edit page"
              style={{ all:'unset', cursor:'pointer', fontWeight:650, color:'var(--text-1)', fontSize:14, display:'flex', alignItems:'center', gap:6, maxWidth:'100%' }}>
              <span style={{ overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{page.title||<span style={{ color:'var(--text-2)', fontStyle:'italic' }}>Untitled</span>}</span>
              {page.is_password_protected && <Lock size={12} style={{ color:'var(--text-3)', flexShrink:0 }} aria-label="Password protected" />}
            </button>
            <div style={{ fontSize:12, color:'var(--text-3)', fontFamily:'monospace', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', marginTop:2 }}>/p/{page.slug}</div>
            <PageTags page={page} onFolder={onFolder} />
          </div>
        </div>
      </td>
      <td style={cell}><StatusPill page={page} /></td>
      <td style={cell}>
        <button type="button" onClick={()=>onAnalytics(page)} title="Views & analytics"
          style={{ display:'inline-flex', alignItems:'center', gap:5, background:'transparent', border:'1px solid transparent', borderRadius:7, padding:'4px 8px', cursor:'pointer', fontSize:13, fontWeight:600, color:'var(--text-1)', ...(hover?{border:'1px solid var(--border)', background:'var(--card-bg)'}:{}) }}>
          <Eye size={13} strokeWidth={2} style={{ color:'var(--text-3)' }} /> {(page.view_count??0).toLocaleString('en-IN')}
        </button>
      </td>
      <td style={{ ...cell, whiteSpace:'nowrap', color:'var(--text-2)', fontSize:12.5 }} title={page.updated_at ? formatIst(page.updated_at) : ''}>
        {relTime(page.updated_at || page.created_at)}
      </td>
      <td style={{ ...cell, whiteSpace:'nowrap', textAlign:'right' }}>
        <div style={{ display:'inline-flex', gap:6, alignItems:'center' }}>
          <button style={{ ...btnTiny, background:'var(--accent-btn)', color:'var(--accent-fg)', border:'none', padding:'6px 14px', borderRadius:8, fontWeight:600, fontSize:12, display:'inline-flex', alignItems:'center', gap:5 }} onClick={()=>onEdit(page)} disabled={openingId===page.id}>
            <PenLine size={12} /> {openingId===page.id ? 'Opening…' : 'Edit'}
          </button>
          <CopyLinkButton page={page} onCopied={onCopied} />
          <a href={page.is_published ? `/p/${page.slug}` : undefined} target="_blank" rel="noopener noreferrer" aria-label="Open live page" title={page.is_published ? 'Open live page' : 'Not published yet'}
            style={{ ...btnTiny, padding:'6px 8px', borderRadius:8, display:'inline-flex', alignItems:'center', color:'var(--text-2)', opacity:page.is_published?1:0.45, pointerEvents:page.is_published?'auto':'none' }}>
            <ExternalLink size={14} />
          </a>
          <RowMenu page={page} onPublish={onPublish} onShare={onShare} onAnalytics={onAnalytics} onDelete={onDelete} onClone={onClone} onMove={onMove} cloning={cloning} />
        </div>
      </td>
    </tr>
  )
})

// ---------------------------------------------------------------------------
// Mobile card
// ---------------------------------------------------------------------------
const PageCard = memo(function PageCard({ page, onEdit, onPublish, onShare, onAnalytics, onDelete, onClone, onMove, onFolder, onCopied, cloning }) {
  return (
    <div style={{ background:'var(--card-bg)', border:'1px solid var(--border)', borderRadius:14, padding:14, display:'flex', flexDirection:'column', gap:10 }}>
      <div style={{ display:'flex', gap:10, alignItems:'flex-start' }}>
        <div style={{ width:36, height:36, borderRadius:9, background:'var(--bg-base)', border:'1px solid var(--border)', display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0, color:'var(--text-2)' }}>
          <TypeIcon type={page.content_type} size={15} />
        </div>
        <div style={{ flex:1, minWidth:0 }}>
          <button type="button" onClick={()=>onEdit(page)} style={{ all:'unset', cursor:'pointer', fontWeight:650, fontSize:15, color:'var(--text-1)', display:'block', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', maxWidth:'100%' }}>
            {page.title||'Untitled'}{page.is_password_protected && <Lock size={11} style={{ marginLeft:5, color:'var(--text-3)' }} />}
          </button>
          <div style={{ fontSize:11.5, color:'var(--text-3)', fontFamily:'monospace', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', marginTop:2 }}>/p/{page.slug}</div>
          <PageTags page={page} onFolder={onFolder} />
        </div>
        <RowMenu page={page} onPublish={onPublish} onShare={onShare} onAnalytics={onAnalytics} onDelete={onDelete} onClone={onClone} onMove={onMove} cloning={cloning} />
      </div>
      <div style={{ display:'flex', alignItems:'center', gap:10, fontSize:12, color:'var(--text-2)' }}>
        <StatusPill page={page} />
        <button type="button" onClick={()=>onAnalytics(page)} style={{ all:'unset', cursor:'pointer', display:'inline-flex', alignItems:'center', gap:4 }}>
          <Eye size={12} /> {(page.view_count??0).toLocaleString('en-IN')}
        </button>
        <span style={{ marginLeft:'auto' }}>Edited {relTime(page.updated_at || page.created_at)}</span>
      </div>
      <div style={{ display:'flex', gap:6 }}>
        <button style={{ ...btnPrimary, flex:1, padding:'9px 10px', fontSize:13, borderRadius:9 }} onClick={()=>onEdit(page)}>Edit</button>
        <CopyLinkButton page={page} onCopied={onCopied} />
        <a href={page.is_published ? `/p/${page.slug}` : undefined} target="_blank" rel="noopener noreferrer" aria-label="Open live page"
          style={{ ...btnTiny, padding:'9px 11px', borderRadius:9, display:'inline-flex', alignItems:'center', color:'var(--text-2)', opacity:page.is_published?1:0.45, pointerEvents:page.is_published?'auto':'none' }}>
          <ExternalLink size={14} />
        </a>
      </div>
    </div>
  )
})

// ---------------------------------------------------------------------------
// Main PagesManager
// ---------------------------------------------------------------------------
// /pages lists pages; /pages/<id> opens one in the main column beside the
// tree (deep links, refresh and Back all work); /pages/new?type=… starts a new
// one, which takes its id in the address bar on its first save.

// What the list shows, reduced to the fields that change it. Comparing these
// is how a poll that brought back the same list is told apart from one that
// did not, when the ETag itself cannot be read.
function listSignature(list) {
  return list.map(p => [p.id, p.updated_at, p.title, p.is_published, p.has_unpublished_changes, p.view_count, p.metadata?.folder, p.expires_at, p.slug].join('|')).join('\n')
}

// A list row from a full page: the list never carries content.
function listRow(p) {
  if (!p) return p
  const { content, ...rest } = p
  return rest
}

const POLL_MS = 60_000
const LIST_PAGE = 100

// A callback whose identity never changes but always runs the latest code,
// so memoised rows are not re-rendered by a parent render.
function useStableCallback(fn) {
  const ref = useRef(fn)
  ref.current = fn
  return useCallback((...args) => ref.current(...args), [])
}
const EDITOR_CSS = `
@media (min-width: 768px) {
  body:has(.cmt-dock) .ft-page-editor { padding-right: min(380px, 100vw); box-sizing: border-box; }
  body:has(.cmt-dock) .ft-page-editor [data-docked-hide] { display: none !important; }
}
`

function parseRoute(pathname) {
  const m = /^\/pages\/([^/]+)\/?$/.exec(pathname || '')
  if (!m) return { id: null, isNew: false }
  const seg = decodeURIComponent(m[1])
  return seg === 'new' ? { id: null, isNew: true } : { id: seg, isNew: false }
}

export default function PagesManager() {
  const isMobile = useIsMobile()
  // ≤640px: the grouped list of pagesmanager/PagesPhone (≤767px keeps its cards).
  const isPhone = usePhone()
  const location = useLocation()
  const navigate = useNavigate()
  const [pages, setPages] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [listVersion, setListVersion] = useState(0)
  const [treePatch, setTreePatch] = useState(null)
  const [newDbOpen, setNewDbOpen] = useState(false)
  const [analyticsPage, setAnalyticsPage] = useState(null)
  // A "someone read your page" notification links here with ?analytics=<id>.
  useEffect(() => {
    try {
      const id = new URLSearchParams(window.location.search).get('analytics')
      if (!id || analyticsPage) return
      const pg = pages.find(p => p.id === id)
      if (pg) {
        setAnalyticsPage(pg)
        const u = new URL(window.location.href); u.searchParams.delete('analytics')
        window.history.replaceState(window.history.state, '', u.toString())
      }
    } catch { /* no-op */ }
  }, [pages, analyticsPage])
  const [sharePage, setSharePage] = useState(null)
  const [toast, setToast] = useState({ msg:'', ok:true, action:null })
  const [search, setSearch] = useState('')
  const [filterTab, setFilterTab] = useState('all')
  // '' = every folder, UNFILED = pages with no folder, otherwise a folder name.
  const [folderFilter, setFolderFilter] = useState('')
  const [movePage, setMovePage] = useState(null)
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const [trashCount, setTrashCount] = useState(null)
  const [sortBy, setSortBy] = useState(() => { try { return localStorage.getItem('pages_sort') || 'updated' } catch { return 'updated' } })
  useEffect(() => { try { localStorage.setItem('pages_sort', sortBy) } catch {} }, [sortBy])
  const searchRef = useRef(null)
  const editorApi = useRef(null)
  const route = parseRoute(location.pathname)
  const editing = route.isNew || !!route.id

  const toastTimer = useRef(null)
  const showToast = useCallback((msg, ok = true, action = null) => {
    clearTimeout(toastTimer.current)
    setToast({ msg, ok, action })
    toastTimer.current = setTimeout(() => setToast({ msg:'', ok:true, action:null }), action ? 7000 : 3500)
  }, [])
  useEffect(() => () => clearTimeout(toastTimer.current), [])

  // ── The list ──────────────────────────────────────────────────────────────
  // Track IDs the user explicitly trashed so background refreshes can't restore them.
  const deletedIdsRef = useRef(new Set())
  const etagRef = useRef(null)
  const sigRef = useRef(null)
  const loadPages = useCallback(async (silent = false) => {
    if (!silent) { setLoading(true); setError(null) }
    try {
      let list
      if (api.pages.listIfChanged) {
        const r = await api.pages.listIfChanged(silent ? etagRef.current : null)
        if (r?.notModified) return
        etagRef.current = r?.etag || null
        list = r?.data
      } else {
        list = await api.pages.list({ fresh: true })
      }
      if (list?.detail) throw new Error(list.detail)
      const rows = (Array.isArray(list) ? list : []).filter(p => !deletedIdsRef.current.has(p.id))
      const sig = listSignature(rows)
      if (sig === sigRef.current) return
      sigRef.current = sig
      setPages(rows)
      setListVersion(v => v + 1)
      setError(null)
    } catch (e) {
      if (!silent) setError(e)
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  // Initial load, then keep the list current: on focus and every minute
  // while the tab is visible. An unchanged list costs a 304 and no render.
  useEffect(() => {
    loadPages(false)
    let last = Date.now()
    const tick = () => {
      if (document.hidden || Date.now() - last < 15_000) return
      last = Date.now()
      loadPages(true)
    }
    window.addEventListener('focus', tick)
    const iv = setInterval(tick, POLL_MS)
    return () => { window.removeEventListener('focus', tick); clearInterval(iv) }
  }, [loadPages])

  // A write somewhere changed the list: reload it now (not on the next poll).
  const refreshList = useCallback(() => { etagRef.current = null; sigRef.current = null; loadPages(true) }, [loadPages])

  // Nothing listed: is it because everything is in the trash?
  useEffect(() => {
    if (loading || error || pages.length || !api.pageTree?.trash) { setTrashCount(null); return }
    let live = true
    api.pageTree.trash().then(t => { if (live) setTrashCount(Array.isArray(t) ? t.length : 0) }).catch(() => {})
    return () => { live = false }
  }, [loading, error, pages.length, listVersion])

  // Every save from the editor updates the list and the tree at once.
  const handleSaved = useCallback((saved) => {
    if (!saved?.id) return
    const row = listRow(saved)
    setPages(prev => {
      const idx = prev.findIndex(p => p.id === row.id)
      if (idx < 0) return row.title !== undefined ? [row, ...prev] : prev
      const n = [...prev]
      n[idx] = { ...prev[idx], ...row }
      return n
    })
    setTreePatch({ ...row, _seq: Date.now() })
  }, [])

  // ── Opening pages ─────────────────────────────────────────────────────────
  // The open page: loaded with one request for the page and everything around
  // it. A new page keeps its editor when it takes an id (adoptedRef).
  const [session, setSession] = useState(null) // { key, id, page, ctx, status, error, initialType, initialTitle }
  const adoptedRef = useRef(null)
  const sessionRef = useRef(null)
  sessionRef.current = session
  const loadedReloadRef = useRef(0)
  const [reloadKey, setReloadKey] = useState(0)
  useEffect(() => {
    if (route.isNew) {
      const q = new URLSearchParams(location.search)
      setSession(s => (s?.isNew && s.navKey === location.key) ? s : {
        key: `new-${location.key}`, navKey: location.key, isNew: true, id: null, page: null, ctx: null, status: 'ready',
        initialType: q.get('type') || 'doc', initialTitle: q.get('title') || '',
      })
      return
    }
    if (!route.id) { setSession(null); return }
    if (adoptedRef.current === route.id) {
      adoptedRef.current = null
      setSession(s => (s ? { ...s, id: route.id, isNew: false } : s))
      return
    }
    const cur = sessionRef.current
    if (cur?.id === route.id && cur.status === 'ready' && loadedReloadRef.current === reloadKey) return
    loadedReloadRef.current = reloadKey
    let live = true
    setSession({ key: `${route.id}-${reloadKey}`, id: route.id, status: 'loading' })
    // The editor opens only on the full record. Without it there is nothing
    // to edit: an editor seeded from a list row (no content) would save that
    // emptiness over the real page.
    api.pages.context(route.id)
      .then(c => {
        if (!live) return
        const page = c?.page || c
        if (!page?.id || page.content === undefined) throw Object.assign(new Error('Page not found'), { status: 404 })
        setSession({ key: `${route.id}-${reloadKey}`, id: route.id, page, ctx: c?.page ? c : null, status: 'ready' })
      })
      .catch(e => { if (live) setSession({ key: `${route.id}-err`, id: route.id, status: 'error', error: e }) })
    return () => { live = false }
  }, [route.id, route.isNew, location.key, reloadKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const openPage = useCallback((page, opts = {}) => {
    if (!page?.id) return
    if (page.id === route.id) return
    navigate(`/pages/${page.id}`, { state: { returnTo: opts.returnTo || null, returnLabel: opts.returnLabel || null } })
  }, [navigate, route.id])
  const newPage = useCallback((type = 'doc', title = '') => {
    const q = new URLSearchParams({ type })
    if (title) q.set('title', title)
    navigate(`/pages/new?${q}`)
  }, [navigate])
  const closeEditor = useCallback((info = {}) => {
    const to = info.returnTo || location.state?.returnTo || '/pages'
    navigate(to)
    if (info.discarded) { refreshList(); showToast('Empty row discarded') }
  }, [navigate, location.state, refreshList, showToast])
  const onEditorCreated = useCallback((saved) => {
    adoptedRef.current = saved.id
    navigate(`/pages/${saved.id}`, { replace: true, state: location.state })
  }, [navigate, location.state])

  // /pages?page=<id>&comments=1&thread=<id> (older notification links): the
  // page's own address, with its comments panel on the thread.
  useEffect(() => {
    const q = new URLSearchParams(location.search)
    const id = q.get('page')
    if (!id || route.isNew) return
    if (q.get('comments')) openCommentsPanel(id, q.get('thread'))
    navigate(`/pages/${id}`, { replace: true })
  }, [location.search]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Keyboard ──────────────────────────────────────────────────────────────
  // Ctrl/Cmd+K (or P): go to a page. Ctrl/Cmd+Alt+N: new page. "/" on the
  // list: search. Ctrl/Cmd+\ (the tree) is handled by PageTreeShell. A link
  // shortcut in the editor (Ctrl/Cmd+K with text selected) is left alone.
  useEffect(() => {
    const onKey = (e) => {
      const t = e.target
      const typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
      const mod = e.metaKey || e.ctrlKey
      if (mod && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'K' || e.key === 'p' || e.key === 'P')) {
        if (t?.isContentEditable && (e.key === 'k' || e.key === 'K')) {
          const sel = window.getSelection?.()
          if (sel && !sel.isCollapsed) return
        }
        e.preventDefault()
        setSwitcherOpen(o => !o)
        return
      }
      if (mod && e.altKey && (e.code === 'KeyN' || e.key === 'n' || e.key === 'N')) {
        e.preventDefault()
        newPage('doc')
        return
      }
      if (e.key === '/' && !mod && !e.altKey && !typing && !editing) {
        e.preventDefault(); searchRef.current?.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [newPage, editing])

  // ── List actions ──────────────────────────────────────────────────────────
  const [cloning, setCloning] = useState(null)
  const [buildingRevenue, setBuildingRevenue] = useState(false)

  // A spreadsheet (CSV) becomes a database in one step: the server works
  // out each column's type, so repeating values such as Status or Area become
  // coloured dropdowns, and every row is created.
  const importFileRef = useRef(null)
  const [importingFile, setImportingFile] = useState(false)
  const handleImportFile = useStableCallback(async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || importingFile) return
    // A presentation or PDF becomes a page that shows it (slides in the
    // Office viewer, PDF pages drawn in the app), with the file to download.
    if (/\.(pptx?|ppsx?|pdf)$/i.test(file.name)) {
      if (file.size > 25_000_000) { showToast('That file is larger than 25 MB.', false); return }
      setImportingFile(true)
      try {
        const up = await api.pages.uploadAsset(file)
        if (!up || up.error || up.detail) throw new Error(up?.detail || up?.error?.message || up?.error || 'Upload failed')
        const href = absUrl(up.url)
        const title = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Presentation'
        const doc = { type: 'doc', content: [
          { type: 'embed', attrs: { url: href } },
          { type: 'paragraph', content: [{ type: 'text', text: `Download ${file.name}`, marks: [{ type: 'link', attrs: { href } }] }] },
        ] }
        const created = await api.pages.create({
          title, content_type: 'doc', content: JSON.stringify(doc),
          slug: slugify(`${title}-${Date.now().toString(36)}`), client_request_id: newRequestId(),
        })
        if (created?.detail || created?.error) throw new Error(created.detail || created.error)
        setPages(prev => [listRow(created), ...prev])
        refreshList()
        openPage(created)
        showToast(`“${title}” is ready as a page`)
      } catch (err) { showToast(friendlyError(err), false) }
      finally { setImportingFile(false) }
      return
    }
    // A workbook: every tab becomes its own database, in one go.
    if (/\.xlsx$/i.test(file.name)) {
      if (file.size > 10_000_000) { showToast('That file is larger than 10 MB.', false); return }
      setImportingFile(true)
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let bin = ''
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
        const out = await api.databases.fromXlsx({ title: file.name.replace(/\.[^.]+$/, ''), data: btoa(bin) })
        const dbs = out?.databases || []
        refreshList()
        if (dbs[0]) openPage(dbs[0])
        showToast(dbs.length > 1
          ? `Imported ${dbs.length} tabs (${dbs.map(d => d.title).join(', ')}) with ${out.created} rows`
          : `Imported ${out.created} row${out.created === 1 ? '' : 's'} into “${dbs[0]?.title}”`)
      } catch (err) { showToast(friendlyError(err), false) }
      finally { setImportingFile(false) }
      return
    }
    if (/\.(xls|numbers)$/i.test(file.name)) {
      showToast('Save it as .xlsx (Excel) or CSV first, then import that file.', false)
      return
    }
    if (file.size > 5_000_000) { showToast('That file is larger than 5 MB.', false); return }
    setImportingFile(true)
    try {
      let text = await file.text()
      // Tab-separated files (copied from a sheet) become CSV.
      if (/\.tsv$/i.test(file.name) || (!text.includes(',') && text.includes('\t'))) {
        text = text.split(/\r?\n/).map(line => line.split('\t').map(c => /[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c).join(',')).join('\n')
      }
      const title = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Imported database'
      const db = await api.databases.fromCsv({ title: title.charAt(0).toUpperCase() + title.slice(1), csv: text })
      refreshList()
      openPage(db)
      showToast(`Imported ${db.created} row${db.created === 1 ? '' : 's'} into “${db.title}”`)
    } catch (err) { showToast(friendlyError(err), false) }
    finally { setImportingFile(false) }
  })

  // A spreadsheet page of every project, filled from the workspace's own
  // invoices, projects and status board, opened straight away.
  const handleRevenueSheet = useStableCallback(async () => {
    if (buildingRevenue) return
    setBuildingRevenue(true)
    try {
      const sheet = await api.insights.revenueSheet()
      const created = await api.pages.create({
        title: sheet.title, content_type: 'csv', content: sheet.content,
        slug: slugify(`project-revenue-${Date.now().toString(36)}`), metadata: { sheet: sheet.sheet },
        client_request_id: newRequestId(),
      })
      if (created?.detail||created?.error) throw new Error(created.detail||created.error)
      setPages(prev=>[listRow(created), ...prev])
      refreshList()
      openPage(created)
      showToast(`Revenue sheet ready: ${sheet.projects} projects with status, revenue and costs`)
    } catch (e) { showToast(friendlyError(e), false) }
    finally { setBuildingRevenue(false) }
  })
  const handlePublishToggle = useStableCallback(async (page) => {
    try {
      const updated = await api.pages.publish(page.id, !page.is_published)
      if (updated?.detail) throw new Error(updated.detail)
      handleSaved(updated)
      showToast(updated.is_published ? 'Published. The link is live.' : 'Unpublished. The link no longer opens.')
    } catch (e) { showToast(friendlyError(e, 'publish'), false) }
  })

  // Trash is undoable, so it is not asked about first.
  const restorePage = async (id, title) => {
    try {
      await api.pageTree.restore(id)
      deletedIdsRef.current.delete(id)
      refreshList()
      showToast(`Restored “${title || 'Untitled'}”`)
    } catch (e) { showToast(friendlyError(e), false) }
  }
  const trashPage = useStableCallback(async (page) => {
    if (!page?.id) return
    const { id, title } = page
    if (route.id === id) closeEditor()
    setPages(prev => prev.filter(p => p.id !== id))
    deletedIdsRef.current.add(id)
    try {
      const res = await api.pages.delete(id)
      const more = Math.max(0, (res?.trashed?.length || 1) - 1)
      setTimeout(() => deletedIdsRef.current.delete(id), 60_000)
      setTreePatch({ id, _removed: true, _seq: Date.now() })
      refreshList()
      showToast(`Moved “${title || 'Untitled'}”${more ? ` and ${more} sub-page${more === 1 ? '' : 's'}` : ''} to the trash`, true,
        { label: 'Undo', run: () => restorePage(id, title) })
    } catch (e) {
      deletedIdsRef.current.delete(id)
      showToast(friendlyError(e), false)
      refreshList()
    }
  })

  const handleClone = useStableCallback(async (page) => {
    if (cloning) return
    setCloning(page.id)
    try {
      const full = await api.pages.get(page.id)
      // A new, unpublished page: the live one is not touched. It keeps the
      // folder, description and protection setting, but not the expiry, since
      // a copy is usually made to send to someone new.
      const created = await api.pages.create({
        title:`${full.title} (Copy)`, content_type:full.content_type, content:full.content,
        slug:slugify(`${full.title}-copy-${Date.now().toString(36)}`), metadata:full.metadata||{},
        client_request_id: newRequestId(),
      })
      if (created?.detail||created?.error) throw new Error(created.detail||created.error)
      setPages(prev=>[listRow(created), ...prev])
      refreshList()
      openPage(created)
      showToast('Duplicated as a draft. The original is unchanged.')
    } catch (e) { showToast(friendlyError(e), false) }
    finally { setCloning(null) }
  })

  const handleMove = async (page, folder) => {
    try {
      const updated = await api.pages.update(page.id, { metadata:{ ...(page.metadata||{}), folder: folder || undefined } })
      if (updated?.detail||updated?.error) throw new Error(updated.detail||updated.error)
      setPages(prev=>prev.map(p=>p.id===updated.id?{ ...p, ...listRow(updated) }:p))
      setMovePage(null)
      showToast(folder ? `Moved to ${folder}` : 'Removed from folder')
    } catch (e) { showToast(friendlyError(e), false) }
  }

  // Sub-pages, from the tree panel or the editor: made on the server under
  // their parent as documents, then opened. One at a time.
  const creatingChildRef = useRef(false)
  const handleCreateChild = async (parentId) => {
    if (creatingChildRef.current) return
    creatingChildRef.current = true
    try {
      const created = await api.pageTree.createChild(parentId, { title:'Untitled', content_type:'doc', client_request_id: newRequestId() })
      handleTreeCreated(created)
    } catch (e) { showToast(friendlyError(e), false) }
    finally { creatingChildRef.current = false }
  }
  const handleTreeCreated = (created) => {
    if (!created?.id) return
    setPages(prev=>[listRow(created), ...prev.filter(p=>p.id!==created.id)])
    refreshList()
    openPage(created)
  }
  // Renaming the open page from the tree goes through its editor.
  const handleTreeRename = (id, title) => {
    if (editorApi.current?.id === id) { editorApi.current.setTitle(title); return true }
    setPages(prev => prev.map(p => p.id === id ? { ...p, title } : p))
    return false
  }

  const folderCounts = useMemo(() => {
    const m = new Map()
    for (const p of pages) { const f = p.metadata?.folder; if (f) m.set(f, (m.get(f)||0)+1) }
    return [...m.entries()].sort((a,b)=>a[0].localeCompare(b[0]))
  }, [pages])
  const folders = useMemo(() => folderCounts.map(([f])=>f), [folderCounts])
  const unfiledCount = pages.filter(p=>!p.metadata?.folder).length

  const deferredSearch = useDeferredValue(search)
  const [shown, setShown] = useState(LIST_PAGE)
  useEffect(() => { setShown(LIST_PAGE) }, [deferredSearch, filterTab, folderFilter, sortBy])
  const filtered = useMemo(() => {
  const ts = (v) => (v ? new Date(v).getTime() : 0) || 0
  const SORTS = {
    updated: (a,b) => ts(b.updated_at||b.created_at) - ts(a.updated_at||a.created_at),
    created: (a,b) => ts(b.created_at) - ts(a.created_at),
    views:   (a,b) => (b.view_count||0) - (a.view_count||0),
    title:   (a,b) => (a.title||'').localeCompare(b.title||'', 'en', { sensitivity:'base', numeric:true }),
  }
  const q = deferredSearch.trim().toLowerCase()
  const now = Date.now()
  return pages.filter(p=>{
    if (p.metadata?.db_row) return false
    const expired = p.expires_at && msUntil(p.expires_at, now) <= 0
    const matchTab=filterTab==='all'||(filterTab==='published'&&p.is_published)||(filterTab==='drafts'&&!p.is_published)||(filterTab==='expired'&&expired)
    const f = p.metadata?.folder || ''
    const matchFolder = !folderFilter || (folderFilter===UNFILED ? !f : f===folderFilter)
    if (!q) return matchTab&&matchFolder
    const hay = [p.title, p.slug, p.metadata?.description, f].filter(Boolean).join(' ').toLowerCase()
    return matchTab&&matchFolder&&q.split(/\s+/).every(w=>hay.includes(w))
  }).sort(SORTS[sortBy] || SORTS.updated)
  }, [pages, deferredSearch, filterTab, folderFilter, sortBy])
  const visible = filtered.length > shown ? filtered.slice(0, shown) : filtered
  const anyFilter = search || filterTab!=='all' || folderFilter
  const clearFilters = () => { setSearch(''); setFilterTab('all'); setFolderFilter('') }

  const totalViews = pages.reduce((s,p)=>s+(p.view_count||0),0)
  const onCopied = useStableCallback(() => showToast('Link copied'))
  const returnLabel = location.state?.returnLabel || (session?.ctx?.row_context?.database ? (session.ctx.row_context.database.title || 'database') : null)

  // ── The open page ─────────────────────────────────────────────────────────
  let editorView = null
  if (editing) {
    if (!session || session.status === 'loading') {
      editorView = (
        <div style={{ padding:isMobile?16:'28px 32px' }} aria-busy="true">
          <SkeletonList rows={4} label="Opening page" />
        </div>
      )
    } else if (session.status === 'error') {
      editorView = (
        <div style={{ padding:isMobile?16:'48px 32px', display:'flex', justifyContent:'center' }}>
          <ErrorCard title="This page could not be opened" message={friendlyError(session.error, 'load')}
            onRetry={errorKind(session.error) === 'not_found' || errorKind(session.error) === 'forbidden' ? null : () => setReloadKey(k => k + 1)}
            onBack={() => navigate('/pages')} />
        </div>
      )
    } else {
      editorView = (
        <PageEditor key={session.key} page={session.page || null} ctx={session.ctx}
          initialType={session.initialType} initialTitle={session.initialTitle}
          folders={folders} onClose={closeEditor} onSaved={handleSaved} onCreated={onEditorCreated}
          onOpenPage={openPage} onCreateChild={handleCreateChild} onTrash={trashPage}
          onToast={showToast} editorApi={editorApi} returnLabel={returnLabel} />
      )
    }
  }

  const switcherPages = useMemo(() => pages.filter(p => !p.metadata?.db_row), [pages])

  return (
    <PageTreeShell isMobile={isMobile} phone={isPhone} refreshKey={listVersion} patch={treePatch} currentId={route.id} fill={editing}
      onOpen={openPage} onNewPage={()=>newPage('doc')} onRename={handleTreeRename}
      onCreated={handleTreeCreated} onChanged={refreshList} onToast={showToast} onDuplicate={handleClone}
      onTrashed={(ids) => { if (route.id && ids.includes(route.id)) closeEditor() }}>
    <style>{EDITOR_CSS}</style>
    {editing ? editorView : isPhone ? (
      <PagesPhone
        pages={pages.filter(p => !p.metadata?.db_row)}
        visible={visible}
        filtered={filtered}
        loading={loading}
        error={error}
        onRetry={() => loadPages(false)}
        search={search}
        setSearch={setSearch}
        filterTab={filterTab}
        setFilterTab={setFilterTab}
        folderFilter={folderFilter}
        setFolderFilter={setFolderFilter}
        folderCounts={folderCounts}
        unfiledCount={unfiledCount}
        unfiled={UNFILED}
        sortBy={sortBy}
        setSortBy={setSortBy}
        clearFilters={clearFilters}
        onOpen={openPage}
        onNew={() => newPage('doc')}
        onNewArtifact={() => newPage('artifact')}
        onNewDatabase={() => setNewDbOpen(true)}
        onTrashOpen={() => setTrashOpen(true)}
        onSwitcher={() => setSwitcherOpen(true)}
        onPublish={handlePublishToggle}
        onShare={setSharePage}
        onAnalytics={setAnalyticsPage}
        onDelete={trashPage}
        onClone={handleClone}
        onMove={setMovePage}
        onCopied={onCopied}
        isExpired={p => !!(p.expires_at && msUntil(p.expires_at) <= 0)}
        typeIcon={p => TYPE_ICONS[p.content_type] || (p.content_type === 'database' ? Database : FileText)}
        relTime={relTime}
        onShowMore={() => setShown(n => n + LIST_PAGE * 2)}
      />
    ) : (
    <div style={{ padding:isMobile?'16px':'28px 32px', maxWidth:1480, margin:'0 auto' }}>
      {/* Header */}
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:isMobile?16:24, gap:12, flexWrap:'wrap' }}>
        <div>
          <h1 style={{ margin:0, fontSize:isMobile?20:26, fontWeight:800, color:'var(--text-1)', letterSpacing:'-0.02em' }}>Pages</h1>
          {!isMobile&&<p style={{ margin:'5px 0 0', fontSize:13, color:'var(--text-2)', lineHeight:1.5 }}>Create docs, spreadsheets & web pages — share publicly with full analytics on every view.</p>}
        </div>
        <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
          {!isMobile && (
            <button type="button" onClick={()=>setSwitcherOpen(true)} title="Go to a page (Ctrl+K)"
              style={{ ...btnGhost, padding:'9px 12px', borderRadius:10, fontSize:13, display:'flex', alignItems:'center', gap:6, border:'1px solid var(--border)' }}>
              <Search size={14} /> Go to page <kbd style={{ fontSize:10, color:'var(--text-3)', border:'1px solid var(--border)', borderRadius:4, padding:'0 4px', fontFamily:'inherit' }}>{IS_MAC ? '⌘K' : 'Ctrl K'}</kbd>
            </button>
          )}
          <button style={{ ...btnSecondary, padding:'9px 14px', borderRadius:10, fontSize:13, display:'flex', alignItems:'center', gap:6 }} onClick={handleRevenueSheet}
            disabled={buildingRevenue} title="A spreadsheet of every project with its status, billed, received, outstanding, costs and profit, filled from your data">
            <Table2 size={15} strokeWidth={2} /> {buildingRevenue ? 'Building…' : 'Revenue sheet'}
          </button>
          <input ref={importFileRef} type="file" accept=".csv,.tsv,.txt,.xlsx,.pptx,.ppt,.ppsx,.pdf,text/csv,text/tab-separated-values,application/pdf,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden onChange={handleImportFile} aria-hidden="true" tabIndex={-1} />
          <button style={{ ...btnSecondary, padding:'9px 14px', borderRadius:10, fontSize:13, display:'flex', alignItems:'center', gap:6 }}
            onClick={()=>importFileRef.current?.click()} disabled={importingFile}
            title="A spreadsheet (Excel or CSV) becomes a database, one per tab; a PowerPoint or PDF becomes a page that shows its slides">
            <FileUp size={15} strokeWidth={2} /> {importingFile ? 'Importing…' : 'Import file'}
          </button>
          <button style={{ ...btnSecondary, padding:'9px 14px', borderRadius:10, fontSize:13, display:'flex', alignItems:'center', gap:6 }} onClick={()=>newPage('artifact')}>
            <Puzzle size={15} strokeWidth={2} /> New artifact
          </button>
          <button style={{ ...btnSecondary, padding:'9px 14px', borderRadius:10, fontSize:13, display:'flex', alignItems:'center', gap:6 }} onClick={()=>setNewDbOpen(true)}>
            <Database size={15} strokeWidth={2} /> New database
          </button>
          <button style={{ ...btnPrimary, padding:'9px 18px', borderRadius:10, fontSize:13, display:'flex', alignItems:'center', gap:6 }} onClick={()=>newPage('doc')}
            title={`New page (${IS_MAC ? '⌘⌥N' : 'Ctrl+Alt+N'})`}>
            <Plus size={15} strokeWidth={2.5} /> New page
          </button>
        </div>
      </div>

      {/* Stats: a compact line on a phone, so the pages come first. */}
      {pages.length>0 && !error && (isMobile ? (
        <div style={{ display:'flex', gap:12, flexWrap:'wrap', fontSize:12, color:'var(--text-2)', marginBottom:12 }}>
          <span><b style={{ color:'var(--text-1)' }}>{pages.length.toLocaleString('en-IN')}</b> pages</span>
          <span><b style={{ color:'var(--fin-positive)' }}>{pages.filter(p=>p.is_published).length.toLocaleString('en-IN')}</b> live</span>
          <span><b style={{ color:'var(--text-1)' }}>{totalViews.toLocaleString('en-IN')}</b> views</span>
        </div>
      ) : (
        <div style={{ display:'grid', gridTemplateColumns:'repeat(4,1fr)', gap:10, marginBottom:22 }}>
          {[
            { label:'Total Pages', value:pages.length.toLocaleString('en-IN'), Icon:Layers, accent:'var(--accent)' },
            { label:'Live', value:pages.filter(p=>p.is_published).length.toLocaleString('en-IN'), Icon:CheckCircle2, accent:'var(--fin-positive)' },
            { label:'Drafts', value:pages.filter(p=>!p.is_published).length.toLocaleString('en-IN'), Icon:PenLine, accent:'var(--fin-warning)' },
            { label:'Total Views', value:totalViews.toLocaleString('en-IN'), Icon:BarChart2, accent:'var(--accent)' },
          ].map(({ label, value, Icon, accent })=>(
            <div key={label} style={{ background:'var(--card-bg)', border:'1px solid var(--border)', borderRadius:12, padding:'14px 18px', display:'flex', alignItems:'center', gap:12 }}>
              <div style={{ width:34, height:34, borderRadius:9, background:`${tint(accent, 0.08)}`, display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0, color:accent }}>
                <Icon size={16} strokeWidth={2} />
              </div>
              <div>
                <div style={{ fontSize:20, fontWeight:700, color:'var(--text-1)', lineHeight:1 }}>{value}</div>
                <div style={{ fontSize:10, color:'var(--text-3)', marginTop:3, fontWeight:600, textTransform:'uppercase', letterSpacing:'0.07em' }}>{label}</div>
              </div>
            </div>
          ))}
        </div>
      ))}

      {/* Search + filter */}
      {pages.length>0&&(
        <div style={{ display:'flex', gap:8, marginBottom:16, flexWrap:'wrap', alignItems:'center' }}>
          <div style={{ position:'relative', flex:isMobile?'1 1 100%':'0 0 auto' }}>
            <Search size={13} strokeWidth={2} style={{ position:'absolute', left:11, top:'50%', transform:'translateY(-50%)', pointerEvents:'none', color:'var(--text-3)' }} />
            <input ref={searchRef} aria-label="Search pages" style={{ ...inputStyle, width:isMobile?'100%':300, padding:'8px 30px 8px 32px', borderRadius:10, fontSize:13 }} placeholder="Search title, link, folder…" value={search} onChange={e=>setSearch(e.target.value)} />
            {!isMobile && !search && <kbd style={{ position:'absolute', right:9, top:'50%', transform:'translateY(-50%)', fontSize:10, color:'var(--text-3)', border:'1px solid var(--border)', borderRadius:4, padding:'0 5px', fontFamily:'inherit', pointerEvents:'none' }}>/</kbd>}
          </div>
          <div style={{ display:'flex', gap:2, background:'var(--card-bg)', border:'1px solid var(--border)', borderRadius:10, padding:3 }}>
            {[['all','All'],['published','Live'],['drafts','Drafts'],['expired','Expired']].map(([val,label])=>(
              <button key={val} onClick={()=>setFilterTab(val)} style={{ padding:'6px 14px', borderRadius:8, border:'none', fontSize:12, fontWeight:600, cursor:'pointer', transition:'all 0.15s', background:filterTab===val?'var(--accent-btn)':'transparent', color:filterTab===val?'var(--accent-fg)':'var(--text-2)' }}>{label}</button>
            ))}
          </div>
          <label style={{ display:'inline-flex', alignItems:'center', gap:6, marginLeft:isMobile?0:'auto', fontSize:12, color:'var(--text-2)' }}>
            <ArrowUpDown size={13} />
            <span className="sr-only">Sort by</span>
            <select value={sortBy} onChange={e=>setSortBy(e.target.value)} aria-label="Sort pages"
              style={{ ...inputStyle, width:'auto', padding:'7px 10px', borderRadius:10, fontSize:12.5 }}>
              <option value="updated">Recently edited</option>
              <option value="created">Newest first</option>
              <option value="views">Most viewed</option>
              <option value="title">Name A–Z</option>
            </select>
          </label>
          {anyFilter&&<button onClick={clearFilters} style={{ ...btnGhost, fontSize:12, padding:'6px 12px', borderRadius:8, display:'inline-flex', alignItems:'center', gap:4 }}><X size={12} /> Clear</button>}
        </div>
      )}

      {/* Folders */}
      {folders.length>0&&(
        <div role="group" aria-label="Folders" style={{ display:'flex', gap:6, marginBottom:16, overflowX:'auto', paddingBottom:2 }}>
          {[['', 'All folders', pages.length], ...folderCounts.map(([f,n])=>[f,f,n]), [UNFILED, 'No folder', unfiledCount]].map(([val,label,n])=>{
            const on = folderFilter===val
            return (
              <button key={val||'__all'} onClick={()=>setFolderFilter(val)} aria-pressed={on}
                style={{ display:'inline-flex', alignItems:'center', gap:5, padding:'6px 12px', borderRadius:999, fontSize:12, fontWeight:600, cursor:'pointer', whiteSpace:'nowrap', border:`1px solid ${on?'var(--accent)':'var(--border)'}`, background:on?'var(--accent-btn)':'var(--card-bg)', color:on?'var(--accent-fg)':'var(--text-2)' }}>
                {val!=='' && val!==UNFILED && <Folder size={12} />}{label} <span style={{ opacity:0.7 }}>{n}</span>
              </button>
            )
          })}
        </div>
      )}

      {loading ? (
        <div style={{ display:'flex', flexDirection:'column', gap:10 }}>
          {Array.from({length:3}).map((_,i)=>(
            <div key={i} style={{ background:'var(--card-bg)', border:'1px solid var(--border)', borderRadius:12, padding:'16px 18px', display:'flex', gap:12, alignItems:'center' }}>
              <div style={{ width:34, height:34, borderRadius:8, background:'var(--border)', flexShrink:0, opacity:0.5 }} />
              <div style={{ flex:1 }}>
                <div style={{ height:12, background:'var(--border)', borderRadius:5, width:`${38+i*10}%`, marginBottom:8, opacity:0.5 }} />
                <div style={{ height:9, background:'var(--border)', borderRadius:5, width:'24%', opacity:0.35 }} />
              </div>
              <div style={{ height:26, width:110, background:'var(--border)', borderRadius:7, opacity:0.4 }} />
            </div>
          ))}
        </div>
      ) : error && !pages.length ? (
        <ErrorCard title="Pages could not be loaded" message={friendlyError(error, 'load')} onRetry={() => loadPages(false)} />
      ) : !pages.length ? (
        <div style={{ textAlign:'center', padding:'60px 24px', border:'1px dashed var(--border)', borderRadius:16, color:'var(--text-2)' }}>
          <div style={{ width:48, height:48, borderRadius:12, background:'var(--card-bg)', border:'1px solid var(--border)', display:'flex', alignItems:'center', justifyContent:'center', margin:'0 auto 16px', color:'var(--text-3)' }}>
            {trashCount ? <Trash2 size={22} strokeWidth={1.5} /> : <FileText size={22} strokeWidth={1.5} />}
          </div>
          {trashCount ? (
            <>
              <div style={{ fontSize:15, fontWeight:600, marginBottom:6, color:'var(--text-1)' }}>Everything is in the trash</div>
              <div style={{ fontSize:13, lineHeight:1.6, maxWidth:380, margin:'0 auto 20px', color:'var(--text-2)' }}>
                {trashCount === 1 ? 'One page is' : `${trashCount.toLocaleString('en-IN')} pages are`} in the trash. Restore {trashCount === 1 ? 'it' : 'them'}, or start something new.
              </div>
              <div style={{ display:'flex', gap:8, justifyContent:'center', flexWrap:'wrap' }}>
                <button type="button" onClick={()=>setTrashOpen(true)} style={{ ...btnSecondary, fontSize:12, borderRadius:8, padding:'8px 14px', display:'inline-flex', alignItems:'center', gap:6 }}><Trash2 size={13} /> Open trash</button>
                <button type="button" onClick={()=>newPage('doc')} style={{ ...btnPrimary, fontSize:12, borderRadius:8, padding:'8px 14px', display:'inline-flex', alignItems:'center', gap:6 }}><Plus size={13} /> New page</button>
              </div>
            </>
          ) : (
            <>
              <div style={{ fontSize:15, fontWeight:600, marginBottom:6, color:'var(--text-1)' }}>No pages yet</div>
              <div style={{ fontSize:13, lineHeight:1.6, maxWidth:360, margin:'0 auto 20px', color:'var(--text-2)' }}>Create documents, databases, spreadsheets or full web pages, and share them with anyone via a public link.</div>
              <div style={{ display:'flex', gap:8, justifyContent:'center', flexWrap:'wrap' }}>
                {[{Icon:FileText,label:'Document',type:'doc'},{Icon:Database,label:'Database',type:'database'},{Icon:Table2,label:'Spreadsheet',type:'csv'},{Icon:Globe,label:'Web page',type:'html'},{Icon:Puzzle,label:'Artifact',type:'artifact'}].map(b=>(
                  <button key={b.label} onClick={()=>b.type === 'database' ? setNewDbOpen(true) : newPage(b.type)} style={{ ...btnSecondary, fontSize:12, borderRadius:8, padding:'8px 14px', display:'inline-flex', alignItems:'center', gap:6 }}>
                    <b.Icon size={13} strokeWidth={1.75} /> {b.label}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      ) : !filtered.length ? (
        <div style={{ textAlign:'center', padding:'48px 24px', color:'var(--text-2)' }}>
          <div style={{ width:40, height:40, borderRadius:10, background:'var(--card-bg)', border:'1px solid var(--border)', display:'flex', alignItems:'center', justifyContent:'center', margin:'0 auto 12px', color:'var(--text-3)' }}>
            <Search size={18} strokeWidth={1.5} />
          </div>
          <div style={{ fontSize:14, fontWeight:600, marginBottom:4, color:'var(--text-1)' }}>No pages match your search</div>
          <div style={{ fontSize:13, marginBottom:16 }}>Try different keywords or clear the filters.</div>
          <button onClick={clearFilters} style={{ ...btnSecondary, fontSize:12, borderRadius:8, display:'inline-flex', alignItems:'center', gap:5 }}><X size={12} /> Clear filters</button>
        </div>
      ) : isMobile ? (
        <div style={{ display:'flex', flexDirection:'column', gap:10 }}>
          {visible.map(page=><PageCard key={page.id} page={page} onEdit={openPage} onPublish={handlePublishToggle} onShare={setSharePage} onAnalytics={setAnalyticsPage} onDelete={trashPage} onClone={handleClone} onMove={setMovePage} onFolder={setFolderFilter} onCopied={onCopied} cloning={cloning} />)}
        </div>
      ) : (
        <div style={{ border:'1px solid var(--border)', borderRadius:16, overflow:'hidden', boxShadow:'0 1px 8px rgba(0,0,0,0.06)' }}>
          <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
            <thead>
              <tr style={{ background:'var(--card-bg)', borderBottom:'1px solid var(--border)' }}>
                {[['Page'],['Status'],['Views'],['Last edited'],['Actions','right']].map(([h,align])=>(
                  <th key={h} style={{ padding:'11px 16px', textAlign:align||'left', fontWeight:700, color:'var(--text-2)', whiteSpace:'nowrap', fontSize:10.5, textTransform:'uppercase', letterSpacing:'0.07em' }}>
                    {h==='Actions' ? <span className="sr-only">Actions</span> : h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((page,idx)=>(
                <PageRow key={page.id} page={page} idx={idx} total={visible.length}
                  onEdit={openPage} onPublish={handlePublishToggle} onShare={setSharePage}
                  onAnalytics={setAnalyticsPage} onDelete={trashPage}
                  onClone={handleClone} onMove={setMovePage} onFolder={setFolderFilter} onCopied={onCopied} cloning={cloning} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!loading && filtered.length > visible.length && (
        <div style={{ display:'flex', justifyContent:'center', marginTop:14 }}>
          <button type="button" onClick={() => setShown(n => n + LIST_PAGE * 2)} style={{ ...btnSecondary, fontSize:12.5 }}>
            Show more ({(filtered.length - visible.length).toLocaleString('en-IN')} more)
          </button>
        </div>
      )}
    </div>
    )}

      <NewDatabaseDialog open={newDbOpen} onClose={()=>setNewDbOpen(false)} onCreated={db=>{ refreshList(); openPage(db) }} />
      {movePage&&<FolderModal page={movePage} folders={folders} onClose={()=>setMovePage(null)} onSave={handleMove} />}
      {analyticsPage&&<AnalyticsDrawer page={analyticsPage} onClose={()=>setAnalyticsPage(null)} />}
      {sharePage&&<ShareModal page={sharePage} onClose={()=>setSharePage(null)} onCopy={()=>showToast('Link copied!')} />}
      <QuickSwitcher open={switcherOpen} pages={switcherPages} onOpen={p => openPage(p)} onCreate={t => newPage('doc', t)} onClose={() => setSwitcherOpen(false)} />
      <TrashDialog open={trashOpen} onClose={() => setTrashOpen(false)} onChanged={(msg) => { refreshList(); if (msg) showToast(msg) }} />

      {toast.msg&&(
        <div role="status" aria-live="polite" style={{ position:'fixed', bottom:isMobile ? 'calc(76px + env(safe-area-inset-bottom, 0px))' : 24, right:isMobile ? 16 : 24, left:isMobile ? 16 : 'auto', zIndex:9999, background:toast.ok?'var(--tooltip-bg)':'var(--danger-btn)', color:'var(--tooltip-fg)', padding:'11px 16px 11px 20px', borderRadius:'10px', fontSize:13, fontWeight:500, boxShadow:'0 4px 20px rgba(0,0,0,0.3)', maxWidth:isMobile ? 'none' : 'calc(100vw - 48px)', display:'flex', alignItems:'center', gap:14 }}>
          <span style={{ flex:1, minWidth:0 }}>{toast.msg}</span>
          {toast.action && (
            <button type="button" onClick={() => { const a = toast.action; setToast({ msg:'', ok:true, action:null }); a.run() }}
              style={{ all:'unset', cursor:'pointer', fontWeight:700, color:'inherit', textDecoration:'underline', textUnderlineOffset:3 }}>
              {toast.action.label}
            </button>
          )}
        </div>
      )}
    </PageTreeShell>
  )
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '')

// A failure with a way forward, instead of an empty list.
function ErrorCard({ title, message, onRetry, onBack }) {
  return (
    <div role="alert" style={{ maxWidth:440, margin:'24px auto', textAlign:'center', padding:'28px 24px', border:'1px solid var(--fin-neg-border)', background:'var(--card-bg)', borderRadius:16 }}>
      <div style={{ width:44, height:44, borderRadius:12, background:'var(--fin-neg-bg)', color:'var(--fin-negative)', display:'flex', alignItems:'center', justifyContent:'center', margin:'0 auto 14px' }}>
        <AlertTriangle size={20} />
      </div>
      <div style={{ fontSize:15, fontWeight:700, color:'var(--text-1)', marginBottom:6 }}>{title}</div>
      <div style={{ fontSize:13, color:'var(--text-2)', lineHeight:1.6, marginBottom:18 }}>{message}</div>
      <div style={{ display:'flex', gap:8, justifyContent:'center' }}>
        {onBack && <button type="button" onClick={onBack} style={{ ...btnSecondary, fontSize:12.5 }}>Back to pages</button>}
        {onRetry && <button type="button" onClick={onRetry} style={{ ...btnPrimary, fontSize:12.5, display:'inline-flex', alignItems:'center', gap:6 }}><RefreshCw size={13} /> Retry</button>}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------
const inputStyle = { display:'block', width:'100%', padding:'7px 10px', border:'1px solid var(--border)', borderRadius:'10px', background:'var(--card-bg)', color:'var(--text-1)', fontSize:13, outline:'none', boxSizing:'border-box' }
const labelStyle = { display:'block', fontSize:10, fontWeight:600, color:'var(--text-2)', marginBottom:3, textTransform:'uppercase', letterSpacing:'0.05em' }
const btnBase = { border:'none', borderRadius:'10px', padding:'8px 16px', fontSize:13, fontWeight:600, cursor:'pointer' }
const btnPrimary = { ...btnBase, background:'var(--accent-btn)', color:'var(--accent-fg)' }
const btnSecondary = { ...btnBase, background:'var(--card-bg)', color:'var(--text-1)', border:'1px solid var(--border)' }
const btnGhost = { ...btnBase, background:'transparent', color:'var(--text-2)', padding:'7px 12px' }
const btnTiny = { ...btnBase, padding:'4px 10px', fontSize:12, background:'var(--card-bg)', color:'var(--text-1)', border:'1px solid var(--border)' }
