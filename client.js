/**
 * dsh-dl-progress — browser half.
 *
 * Registered through the shell.overlay slot as a React component, so it follows
 * the Host theme (light/dark tokens) and is disposed with the plugin.
 *
 * Data comes from the plugin's own same-origin JSON route, using normal browser
 * credentials. No keys or paths from the Host are rendered: the route exposes
 * only a whitelisted, display-safe shape.
 */
window.__ModuleLoader__.load({
  id: 'dsh-dl-progress',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const { createElement: h, useCallback, useEffect, useRef, useState } = React

    const ID = 'dsh-dl-progress'
    const ROUTE = '/dsh-dl-progress/state'
    const POLL_MS = 700
    const POLL_IDLE_MS = 1200

    /** Byte count, matching the host's formatting. */
    function fmtBytes(n) {
      const v = Number(n) || 0
      if (v < 1024) return Math.round(v) + ' B'
      if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB'
      if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB'
      return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    }

    function fmtSpeed(bps) {
      const v = Number(bps) || 0
      if (v < 1024) return Math.round(v) + ' B/s'
      if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB/s'
      return (v / 1024 / 1024).toFixed(1) + ' MB/s'
    }

    function fmtEta(ms) {
      const s = Math.max(0, Math.round((Number(ms) || 0) / 1000))
      if (s < 60) return s + ' 秒'
      const m = Math.floor(s / 60)
      const r = s % 60
      if (m >= 60) {
        const hr = Math.floor(m / 60)
        const rm = m % 60
        return hr + ' 小时' + (rm ? ' ' + rm + ' 分' : '')
      }
      return r ? m + ' 分 ' + r + ' 秒' : m + ' 分'
    }

    /** Compute a bounded 0..100 percent, or null when the total is unknown. */
    function progressOf(task) {
      const total = Number(task.total) || 0
      const received = Number(task.received) || 0
      if (!(total > 0)) return null
      return Math.max(0, Math.min(100, Math.floor((received / total) * 100)))
    }

    /**
     * Candidate state URLs. Absolute first; a base-relative fallback covers
     * sub-path reverse proxies. Each request re-evaluates rather than locking
     * onto a broken route forever.
     */
    function routeCandidates() {
      const list = [ROUTE]
      try {
        const rel = new URL('dsh-dl-progress/state', document.baseURI).pathname
        if (rel && !list.includes(rel)) list.push(rel)
      } catch { /* ignore malformed base */ }
      return list
    }

    const CSS = `
#${ID}-root{position:fixed;right:16px;bottom:16px;z-index:12;width:min(360px,calc(100vw - 32px));
  display:flex;flex-direction:column;gap:8px;pointer-events:none;
  font:12px/1.45 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;}
#${ID}-root *{box-sizing:border-box}
#${ID}-root .dlp-panel{pointer-events:auto;display:flex;flex-direction:column;gap:8px;max-height:min(60vh,520px);overflow:auto;
  padding:10px;border-radius:12px;
  background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-overlay,#f7f8fa));
  color:var(--dsw-alias-label-primary,#1f2329);
  border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,rgba(0,0,0,.14)));
  box-shadow:0 8px 24px rgba(0,0,0,.18);}
#${ID}-root .dlp-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-weight:600;font-size:12px;}
#${ID}-root .dlp-count{font-weight:400;margin-left:6px;color:var(--dsw-alias-label-secondary,#6b7280);}
#${ID}-root .dlp-toggle{all:unset;cursor:pointer;line-height:1;padding:2px 4px;border-radius:4px;color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;}
#${ID}-root .dlp-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4c8dff);outline-offset:2px}
#${ID}-root .dlp-card{padding:8px 10px;border-radius:9px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#f5f6f8));
  border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));display:flex;flex-direction:column;gap:6px;}
#${ID}-root .dlp-top{display:flex;align-items:center;justify-content:space-between;gap:8px;}
#${ID}-root .dlp-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;}
#${ID}-root .dlp-state{flex:none;font-size:11px;font-weight:600;padding:1px 6px;border-radius:999px;white-space:nowrap;}
#${ID}-root .dlp-state.is-running{color:var(--dsw-alias-brand-primary,#2f6feb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4c8dff) 14%,transparent);}
#${ID}-root .dlp-state.is-done{color:var(--dsw-alias-state-success-primary,#1a7f37);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#30a46c) 14%,transparent);}
#${ID}-root .dlp-state.is-failed{color:var(--dsw-alias-state-error-primary,#c9252d);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 14%,transparent);}
#${ID}-root .dlp-track{height:6px;border-radius:3px;background:var(--dsw-alias-border-l1,rgba(0,0,0,.10));overflow:hidden;}
#${ID}-root .dlp-fill{height:100%;border-radius:3px;background:var(--dsw-alias-brand-primary,#4c8dff);transition:width .25s ease;}
#${ID}-root .dlp-fill.is-done{background:var(--dsw-alias-state-success-primary,#30a46c);}
#${ID}-root .dlp-fill.is-failed{background:var(--dsw-alias-state-error-primary,#e5484d);}
#${ID}-root .dlp-stripe{height:100%;width:100%;border-radius:3px;
  background:repeating-linear-gradient(90deg,var(--dsw-alias-brand-primary,#4c8dff) 0 20px,transparent 20px 40px);
  animation:${ID}-march .9s linear infinite;opacity:.7;}
#${ID}-root .dlp-meta{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 10px;color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;font-variant-numeric:tabular-nums;}
#${ID}-root .dlp-detail{color:var(--dsw-alias-state-error-primary,#c9252d);font-size:11px;word-break:break-word;}
#${ID}-root .dlp-offline{font-size:11px;color:var(--dsw-alias-state-warn-primary,#9a6700);}
@keyframes ${ID}-march{from{background-position:0 0}to{background-position:40px 0}}
@media (prefers-reduced-motion:reduce){
  #${ID}-root .dlp-fill{transition:none}
  #${ID}-root .dlp-stripe{animation:none;background:var(--dsw-alias-brand-primary,#4c8dff);opacity:.45}
}
`

    /** One download task card. All text is plain React text; nothing is parsed as HTML. */
    function TaskCard({ task }) {
      const status = task.status === 'running' || task.status === 'done' || task.status === 'failed' ? task.status : 'failed'
      const pct = status === 'done' ? 100 : progressOf(task)
      const received = Number(task.received) || 0
      const total = Number(task.total) || 0
      // Only a running task may show the indeterminate stripe. A terminal
      // task with an unknown total is drawn as a full red/green bar instead.
      const isUnknown = status === 'running' && pct === null
      const name = String(task.name || task.id || '下载任务')

      let statusLabel
      if (status === 'done') statusLabel = '已完成'
      else if (status === 'failed') statusLabel = '失败'
      else if (pct !== null) statusLabel = pct + '%'
      else statusLabel = '下载中'

      const parts = []
      if (total > 0) parts.push(fmtBytes(received) + ' / ' + fmtBytes(total))
      else if (received > 0) parts.push(fmtBytes(received))
      if (pct !== null && status === 'running') parts.push(pct + '%')
      if (status === 'failed' && total === 0 && received === 0) parts.push('未完成')
      if (pct !== null && status === 'done' && total > 0) parts.push('100%')

      const right = []
      if (status === 'running' && Number(task.speed) > 0) right.push(fmtSpeed(task.speed))
      if (status === 'running' && task.etaMs != null && Number(task.speed) > 0) right.push('剩 ' + fmtEta(task.etaMs))
      const ariaNow = isUnknown || (status === 'failed' && pct === null) ? undefined : (pct ?? 0)
      const ariaText = isUnknown ? '下载中，总大小未知' : (status === 'failed' && pct === null ? '失败' : pct + '%')

      return h('div', { className: 'dlp-card', role: 'listitem' },
        h('div', { className: 'dlp-top' },
          h('span', { className: 'dlp-name', title: name }, name),
          h('span', { className: 'dlp-state is-' + status }, statusLabel),
        ),
        h('div', { className: 'dlp-track', role: 'progressbar',
          'aria-label': name,
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': ariaNow,
          'aria-valuetext': ariaText,
        },
          isUnknown
            ? h('div', { className: 'dlp-stripe' })
            : h('div', { className: 'dlp-fill is-' + status, style: { width: (pct ?? (status === 'failed' ? 0 : 100)) + '%' } }),
        ),
        (parts.length > 0 || right.length > 0) && h('div', { className: 'dlp-meta' },
          h('span', null, parts.join(' · ')),
          right.length > 0 && h('span', null, right.join(' · ')),
        ),
        task.status === 'failed' && task.detail && h('div', { className: 'dlp-detail' }, String(task.detail)),
      )
    }

    function DownloadPanel() {
      const [tasks, setTasks] = useState([])
      const [offline, setOffline] = useState(false)
      const [collapsed, setCollapsed] = useState(false)
      const alive = useRef(true)
      const timer = useRef(0)
      const inFlight = useRef(false)
      const routeIdx = useRef(0)
      const failures = useRef(0)
      const tasksRef = useRef(tasks)
      tasksRef.current = tasks

      const tick = useCallback(async () => {
        if (!alive.current || inFlight.current) return
        if (typeof document !== 'undefined' && document.hidden) return
        inFlight.current = true
        const next = () => {
          if (!alive.current) return
          clearTimeout(timer.current)
          const running = tasksRef.current.some((t) => t && t.status === 'running')
          timer.current = setTimeout(tick, running ? POLL_MS : POLL_IDLE_MS)
        }
        const candidates = routeCandidates()
        let ok = false
        try {
          for (let attempt = 0; attempt < candidates.length && !ok; attempt++) {
            const idx = (routeIdx.current + attempt) % candidates.length
            let controller
            let timeout
            try {
              controller = new AbortController()
              timeout = setTimeout(() => controller.abort(), 8000)
              const res = await fetch(candidates[idx], { cache: 'no-store', credentials: 'same-origin', signal: controller.signal })
              if (!res.ok) { try { await res.body?.cancel?.() } catch { /* ignore */ } continue }
              const data = await res.json()
              if (!alive.current) return
              const list = Array.isArray(data && data.tasks) ? data.tasks : []
              tasksRef.current = list
              setTasks(list)
              routeIdx.current = idx
              failures.current = 0
              setOffline(false)
              ok = true
            } catch { /* try next candidate, keep last known state */ }
            finally { clearTimeout(timeout) }
          }
          if (!ok && alive.current) {
            failures.current += 1
            if (failures.current >= 2) setOffline(true)
          }
        } finally {
          inFlight.current = false
          next()
        }
      }, [])

      useEffect(() => {
        alive.current = true
        tick()
        const onVisibility = () => {
          clearTimeout(timer.current)
          if (!document.hidden) tick()
        }
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          alive.current = false
          clearTimeout(timer.current)
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [tick])

      if (tasks.length === 0) return null

      const running = tasks.filter((t) => t && t.status === 'running').length
      const finished = tasks.filter((t) => t && t.status !== 'running').length
      const shown = tasks.slice().sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))
      const counter = running > 0
        ? running + ' 个进行中' + (finished > 0 ? ' · ' + finished + ' 个已结束' : '')
        : tasks.length + ' 个任务'
      return h('div', { id: ID + '-root' },
        h('style', null, CSS),
        h('div', { className: 'dlp-panel', role: 'region', 'aria-label': '下载任务', 'aria-live': 'polite' },
          h('div', { className: 'dlp-head' },
            h('span', null, '下载任务',
              h('span', { className: 'dlp-count' }, counter),
            ),
            h('button', { type: 'button', className: 'dlp-toggle', 'aria-expanded': !collapsed,
              onClick: () => setCollapsed((v) => !v) }, collapsed ? '展开' : '收起'),
          ),
          offline && h('div', { className: 'dlp-offline' }, '暂时无法获取下载状态，显示的是上次结果。'),
          !collapsed && h('div', { role: 'list', className: 'dlp-list', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            shown.map((task, i) => h(TaskCard, { key: String(task.id || i), task })),
          ),
        ),
      )
    }

    function apply(ctx) {
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: ID,
        order: 90,
      }, DownloadPanel))
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
