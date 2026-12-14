/**
 * dsh-dl-progress — Host entry point.
 *
 * Mounts:
 *   - the bundled download_file tool (accurate byte progress),
 *   - a jobs observer for shell downloads (size-polling fallback),
 *   - a small same-origin JSON state route for the Web client.
 *
 * The manager lives in ./lib/manager.js and has no Cordis dependency so the
 * whole state machine can be tested with plain Node.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DownloadManager } from './lib/manager.js'

/** Stable plugin name; matches cordis.patch.yml. */
export const name = 'dsh-dl-progress'

/** Core services this plugin cannot work without. */
export const inject = ['webServer', 'jobs', 'tools']

/** State API prefix. Same-origin clients use it with their normal credentials. */
const ROUTE = '/dsh-dl-progress'

/** No config schema: defaults are intentional and documented in the README. */
function buildManager(ctx) {
  return new DownloadManager({
    progressDir: join(homedir(), '.dsh', 'download-progress'),
  })
}

/** Register HTTP, tool, and job-event effects; return the manager for tests. */
export function apply(ctx, options = {}) {
  const manager = options.manager ?? buildManager(ctx)
  let active = true

  const route = {
    kind: 'prefix',
    path: ROUTE,
    auth: 'required',
    async handler(req, res) {
      const url = String(req.url || '').split('?')[0]
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if (url === ROUTE) {
        res.writeHead(307, { Location: `${ROUTE}/state` })
        res.end()
        return
      }
      if (url !== `${ROUTE}/state`) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET, HEAD' })
        res.end(JSON.stringify({ error: 'method_not_allowed' }))
        return
      }
      try {
        const body = JSON.stringify(await manager.state())
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(req.method === 'HEAD' ? undefined : body)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-dl-progress: state route failed: ${String(error?.message || error)}`)
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'state_unavailable' }))
      }
    },
  }
  ctx.effect(() => ctx.webServer.register(route), 'dsh-dl-progress: state route')

  const tool = {
    name: 'download_file',
    description: '把 http(s) 文件流式下载到本地，并在 DSH 右下角下载面板显示任务名、真实百分比、速率和剩余时间。'
      + '下载文件优先用它，不要用 curl / Invoke-WebRequest：它自己写盘并统计字节，不受 shell 路径与引号影响。'
      + 'path 必须是绝对路径；省略则存到系统临时目录并以 URL 文件名命名。不会覆盖已存在文件，遇到重名自动改名为「名称 (1)」。'
      + '单次最大 8 GB；失败会返回 ok:false 与明确原因。',
    // ctx.tools.register takes raw JSON Schema. `defineTool`'s friendlier
    // property DSL is deliberately not used here, because a plain object tool
    // must pass DSH 0.3's assertSupportedJsonSchema unchanged.
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) 下载地址' },
        path: { type: 'string', description: '保存的绝对路径（可选）' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['ok'],
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.message ?? '') }],
    },
    async execute(args, exec) {
      return manager.runDownload(args, exec)
    },
  }
  ctx.effect(() => ctx.tools.register(tool), 'dsh-dl-progress: download_file tool')

  ctx.effect(() => () => {
    active = false
    manager.dispose()
  }, 'dsh-dl-progress: manager lifetime')

  ctx.effect(() => ctx.jobs.events.subscribe({}, (event) => {
    if (!active) return
    try {
      // handleJobEvent only awaits on settled events; registered events are synchronous.
      manager.handleJobEvent(event).catch(() => { /* contained */ })
    } catch { /* observation must never break the host */ }
  }), 'dsh-dl-progress: jobs observation')

  return manager
}
