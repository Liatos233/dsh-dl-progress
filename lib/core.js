/**
 * Pure download helpers shared by the Host entry point and the unit tests.
 * No Cordis or filesystem side effects live here.
 */
import { basename, isAbsolute } from 'node:path'

/** A download can only move this many bytes in one call. */
export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024 * 1024

/** Recognise commands that download or install something. */
export const DOWNLOAD_CMD = /(\bwget\b|\bcurl\b[^|;&]*?(?:\s-o\s|\s-O\b|--output(?:-document)?\b)|\baria2c\b[^|;&]*?(?:\s-o\s|--dir\b)|\bgit\s+clone\b|\bpip3?\s+install\b|\bnpm\s+(?:i|install|ci|exec)\b|\bnpx\b|\bpnpm\s+(?:i|install|add|exec|dlx)\b|\byarn\s+(?:add|install|dlx)\b|\bhuggingface-cli\s+download\b|\bhf\s+download\b|\bollama\s+pull\b|\binvoke-webrequest\b[^|;&]*?-outfile\b|\bstart-bitstransfer\b[^|;&]*?-destination\b)/i

/** Windows absolute paths only: the shell fallback stats a literal path. */
export const WIN_ABS = /^(?:[a-zA-Z]:[\\/]|\\\\)/

/** Human readable byte count. */
export function fmtBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return v + ' B'
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB'
  if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB'
  return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}

/** Parse a URL and return the canonical href, or throw a short message. */
export function parseHttpUrl(value) {
  let u
  try { u = new URL(String(value ?? '').trim()) } catch { throw new Error('需要有效的 http(s) 下载地址') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 http(s) 下载地址')
  return u
}

/** Filename from a URL path; falls back to a neutral name. */
export function urlFilename(url) {
  try {
    const tail = new URL(url).pathname.split('/').filter(Boolean).pop() || ''
    const decoded = decodeURIComponent(tail)
    return decoded || 'download.bin'
  } catch {
    return 'download.bin'
  }
}

/** Make a filesystem-safe default name. */
export function safeFilename(name, fallback = 'download.bin') {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 80)
  return cleaned || fallback
}

/**
 * Build and validate the destination path.
 * `resolveDefault` lets the Host use os.tmpdir(); tests pass one explicitly.
 * Returns an absolute path; relative paths are rejected, never guessed.
 */
export function destinationFor(args, resolveDefault) {
  const raw = typeof args?.path === 'string' ? args.path.trim() : ''
  if (raw) {
    if (!isAbsolute(raw)) throw new Error(`保存路径必须是绝对路径: ${raw}`)
    return raw
  }
  return resolveDefault(safeFilename(urlFilename(String(args?.url || ''))))
}

/** Choose a free name next to the target so existing files are never truncated. */
export async function availablePath(dest, exists) {
  if (!(await exists(dest))) return dest
  const name = basename(dest)
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? dest.slice(0, dest.length - name.length + dot) : dest
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let i = 1; i < 10_000; i++) {
    const candidate = `${stem} (${i})${ext}`
    if (!(await exists(candidate))) return candidate
  }
  throw new Error('找不到可用的输出文件名')
}

/** Parse Content-Length; missing/invalid gives 0. */
export function contentLength(headers) {
  const raw = headers?.get?.('content-length')
  if (raw == null || String(raw).trim() === '') return 0
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/** Parse Content-Range total; missing gives 0. */
export function contentRangeTotal(headers) {
  const raw = headers?.get?.('content-range') || ''
  const m = raw.match(/\/(\d+)\s*$/)
  const n = m ? Number(m[1]) : 0
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/** The declared transfer length is compressed while fetch gives decoded bytes. */
export function isEncoded(headers) {
  const encoding = String(headers?.get?.('content-encoding') || '').trim().toLowerCase()
  return encoding !== '' && encoding !== 'identity'
}

/** Remaining milliseconds, or null when it cannot be known. */
export function etaMs(total, received, speed) {
  if (!(total > 0) || !(speed > 1)) return null
  if (received >= total) return 0
  return Math.max(0, Math.round(((total - received) / speed) * 1000))
}

/** Human readable failure classification for the tool and the card. */
export function describeError(error, signal) {
  if (signal?.aborted) return '已取消'
  const name = error?.name || ''
  const message = String(error?.message || error || '')
  // Node's fetch wraps the actual network/stream failure in `cause`.
  const causeText = error?.cause ? String(error.cause.code || error.cause.message || '') : ''
  if (/fetch failed/i.test(message) && causeText) return `连接中断：${causeText.slice(0, 120)}`
  if (name === 'TimeoutError' || name === 'AbortError' || /aborted|timeout/i.test(message)) return '请求超时或连接中断'
  return message || '未知错误'
}

/** A shell job is only successful when the producer says completed / exit 0. */
export function jobOutcome(job) {
  if (!job) return null
  if (job.status === 'failed') return 'failed'
  if (job.status === 'completed') {
    if (typeof job.exitCode === 'number' && job.exitCode !== 0) return 'failed'
    return 'done'
  }
  if (job.status === 'killed') return 'failed'
  if (job.status === 'running' || job.status === 'stopping') return null
  // An unknown status must not be reported as success.
  return 'failed'
}

/** Status label and detail for a shell job's failure. */
export function jobFailureDetail(job) {
  if (!job) return '任务已停止'
  if (typeof job.exitCode === 'number' && job.exitCode !== 0) return `命令退出码 ${job.exitCode}`
  if (job.status === 'killed') return '任务已取消'
  if (typeof job.detail === 'string' && job.detail.trim()) return job.detail.trim().slice(0, 200)
  return '命令未成功结束'
}

/** Keep filesystem/state mutations out of plain objects from the wire. */
export function toPublicTask(t) {
  if (!t) return null
  return {
    id: String(t.id || ''),
    name: String(t.name || t.id || '下载任务'),
    status: t.status === 'running' || t.status === 'done' || t.status === 'failed' ? t.status : 'failed',
    received: Math.max(0, Number(t.received) || 0),
    total: Math.max(0, Number(t.total) || 0),
    speed: Math.max(0, Number(t.speed) || 0),
    etaMs: t.etaMs == null ? null : Math.max(0, Number(t.etaMs) || 0),
    startedAt: Number(t.startedAt) || 0,
    updatedAt: Number(t.updatedAt) || 0,
    source: t.source === 'download_file' ? 'download_file' : (t.source === 'job' ? 'job' : 'file'),
    detail: t.detail ? String(t.detail).slice(0, 240) : '',
  }
}

/** Strip a URL's query/fragment before it reaches logs. */
export function redactUrl(url) {
  try { const u = new URL(url); return u.protocol + '//' + u.host + u.pathname } catch { return '' }
}
