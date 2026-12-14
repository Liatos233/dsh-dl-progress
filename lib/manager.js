/**
 * Download progress manager for dsh-dl-progress.
 *
 * The manager is independent of Cordis so it can be exercised by plain Node
 * tests. It owns three progress sources:
 *   1. the bundled download_file tool (accurate byte progress),
 *   2. shell jobs matched by DOWNLOAD_CMD (file-size polling fallback),
 *   3. optional JSON progress files written by scripts.
 */
import { promises as realFs } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  DEFAULT_MAX_BYTES,
  DOWNLOAD_CMD,
  WIN_ABS,
  availablePath,
  contentLength,
  contentRangeTotal,
  describeError,
  destinationFor,
  etaMs,
  fmtBytes,
  isEncoded,
  jobFailureDetail,
  jobOutcome,
  parseHttpUrl,
  safeFilename,
  toPublicTask,
  urlFilename,
} from './core.js'

const DEFAULTS = {
  maxBytes: DEFAULT_MAX_BYTES,
  keepFinishedMs: 30_000,
  pollMs: 400,
  flushMs: 150,
  connectTimeoutMs: 30_000,
  maxTrackMs: 30 * 60_000,
  probeTimeoutMs: 8_000,
  progressMergeIntervalMs: 1_000,
  staleProgressMs: 10 * 60_000,
  maxTasks: 100,
  maxProgressFiles: 100,
}

/** Write the whole buffer, tolerating short writes. */
async function writeAll(handle, buffer) {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null)
    if (!bytesWritten) throw new Error('写入失败：磁盘没有接受任何数据')
    offset += bytesWritten
  }
}

/** Parse a command string to a URL and an output path, without executing it. */
export function parseDownloadCmd(cmd) {
  const urlMatch = cmd.match(/https?:\/\/[^\s'"`]+/i)
  const url = urlMatch ? urlMatch[0].replace(/[),;]+$/, '') : ''
  let out = ''
  const patterns = [
    /-OutFile\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i,
    /-Destination\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i,
    // `-o` is lowercase-only; `-O` (capital) means remote-name, handled below.
    /(?:^|\s)-o(?:\s+|=)(?:"([^"]+)"|'([^']+)'|(\S+))/,
    /(?:^|\s)--(?:output|output-document|dir)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|(\S+))/i,
  ]
  for (const re of patterns) {
    const m = cmd.match(re)
    if (m) {
      out = m[1] || m[2] || m[3] || ''
      if (out) break
    }
  }
  if (!out && /(?:^|\s)-O(?:\s|$)/.test(cmd) && url) out = urlFilename(url)
  if (!out && /\bwget\b/i.test(cmd) && url) out = urlFilename(url)
  return { url, out }
}

/** Task name: literal absolute filename, then URL tail, then a clipped command. */
export function taskNameFrom(cmd, out, url) {
  if (out && WIN_ABS.test(out)) {
    const base = out.split(/[\\/]/).filter(Boolean).pop()
    if (base) return base.slice(0, 60)
  }
  if (url) {
    let tail = url.split(/[?#]/)[0].split('/').filter(Boolean).pop()
    if (tail) {
      try { tail = decodeURIComponent(tail) } catch { /* keep raw tail */ }
      return tail.slice(0, 60)
    }
  }
  return String(cmd || '').replace(/\s+/g, ' ').trim().slice(0, 60) || '下载任务'
}

export class DownloadManager {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.fs = options.fsImpl ?? realFs
    // Timers use the real clock unless a caller explicitly injects one; tests
    // with a fake clock drive expiry through `now`/`sweepExpired`.
    this.now = options.now ?? (() => Date.now())
    this.setTimeoutImpl = options.setTimeoutImpl ?? setTimeout
    this.tmp = options.tmpDir ?? tmpdir
    this.progressDir = options.progressDir ?? join(tmpdir(), 'dsh-dl-progress-none')
    this.config = { ...DEFAULTS, ...(options.config ?? {}) }
    this.tasks = new Map()
    this.pollTimers = new Map()
    this.expiryTimers = new Map()
    this.controllers = new Map()
    this.ignoredProgress = new Set()
    this.seq = 0
    this.lastProgressMerge = -Infinity
    this.disposed = false
  }

  /** Register a task, keeping the newest maxTasks entries. */
  _add(task) {
    this.tasks.set(task.id, task)
    const max = this.config.maxTasks
    if (this.tasks.size > max) {
      const victims = [...this.tasks.values()]
        .filter((t) => t.status !== 'running')
        .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
      for (const v of victims) {
        if (this.tasks.size <= max) break
        this._remove(v.id)
      }
      // All tasks are running and the cap is reached: do not evict live work.
    }
    return task
  }

  _remove(id) {
    this._stopPoll(id)
    this._clearExpiry(id)
    this.tasks.delete(id)
  }

  _clearExpiry(id) {
    const t = this.expiryTimers.get(id)
    if (t !== undefined) {
      clearTimeout(t)
      this.expiryTimers.delete(id)
    }
  }

  _scheduleExpiry(task) {
    this._clearExpiry(task.id)
    const remaining = this.config.keepFinishedMs - (this.now() - (task.updatedAt || 0))
    const timer = this.setTimeoutImpl(() => {
      this.expiryTimers.delete(task.id)
      const current = this.tasks.get(task.id)
      if (!current || current.status === 'running') return
      if (this.now() - (current.updatedAt || 0) < this.config.keepFinishedMs) {
        this._scheduleExpiry(current)
        return
      }
      if (current.source === 'file') {
        this.ignoredProgress.add(`${current.progressKey}\0${current.progressUpdatedAt}`)
      }
      this._remove(task.id)
    }, Math.max(0, remaining))
    timer.unref?.()
    this.expiryTimers.set(task.id, timer)
  }

  /**
   * Remove expired terminal records synchronously. Called by `list()` and by
   * the Host before timers fire, so a fake or jumped clock cannot leave stale
   * tasks behind until a client happens to poll.
   */
  sweepExpired() {
    const now = this.now()
    for (const [id, t] of this.tasks) {
      if (t.status === 'running') continue
      // Finished tasks live for keepFinishedMs *after* they finish; at the
      // exact boundary they are already expired (tests use a fake clock).
      if (now - (t.updatedAt || 0) < this.config.keepFinishedMs) continue
      if (t.source === 'file') this.ignoredProgress.add(`${t.progressKey}\0${t.progressUpdatedAt}`)
      this._remove(id)
    }
  }

  _finish(task, status, detail = '') {
    if (!task || task.status !== 'running') return
    task.status = status
    task.detail = detail ? String(detail).slice(0, 240) : ''
    task.speed = 0
    task.etaMs = null
    task.updatedAt = this.now()
    this._stopPoll(task.id)
    this._scheduleExpiry(task)
  }

  _stopPoll(id) {
    const timer = this.pollTimers.get(id)
    if (timer !== undefined) {
      clearInterval(timer)
      this.pollTimers.delete(id)
    }
  }

  /** Stop every timer, abort live downloads, release filesystem handles indirectly. */
  dispose() {
    this.disposed = true
    for (const id of [...this.pollTimers.keys()]) this._stopPoll(id)
    for (const timer of this.expiryTimers.values()) clearTimeout(timer)
    this.expiryTimers.clear()
    for (const c of this.controllers.values()) {
      try { c.abort() } catch { /* already aborted */ }
    }
    this.controllers.clear()
  }

  /**
   * Probe a remote total without downloading it:
   * HEAD first; if it does not report a length, a GET with `Range: bytes=0-0`.
   * Never trusts non-2xx responses or encoded lengths.
   */
  async probeTotal(url) {
    const attempt = async (init, preferRange) => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), this.config.probeTimeoutMs)
      timer.unref?.()
      let res
      try {
        res = await this.fetchImpl(url, { redirect: 'follow', ...init, signal: controller.signal })
        if (!res || !res.ok) return 0
        if (isEncoded(res.headers)) return 0
        const fromRange = contentRangeTotal(res.headers)
        const len = contentLength(res.headers)
        return preferRange ? (fromRange || len) : (len || fromRange)
      } finally {
        clearTimeout(timer)
        try { await res?.body?.cancel() } catch { /* body already consumed or absent */ }
      }
    }
    try {
      const head = await attempt({ method: 'HEAD' }, false)
      if (head > 0) return head
    } catch { /* fall back to Range */ }
    try {
      return await attempt({ method: 'GET', headers: { Range: 'bytes=0-0' } }, true)
    } catch {
      return 0
    }
  }

  /** Track a shell job's literal output file and probe its total once. */
  trackJob(id, { file, url }) {
    const startedAt = this.now()
    let lastSize = -1
    let lastAt = startedAt
    let totalTried = false
    const tick = async () => {
      const task = this.tasks.get(id)
      if (!task || task.status !== 'running') {
        this._stopPoll(id)
        return
      }
      const now = this.now()
      if (now - startedAt > this.config.maxTrackMs) {
        this._finish(task, 'failed', `跟踪超时（超过 ${Math.round(this.config.maxTrackMs / 60_000)} 分钟）`)
        return
      }
      if (file) {
        let st
        try { st = await this.fs.stat(file) } catch { st = undefined }
        // The task may have finished while stat was pending.
        if (this.tasks.get(id) !== task || task.status !== 'running') return
        if (st) {
          const delta = lastSize < 0 ? 0 : st.size - lastSize
          const dt = now - lastAt
          if (delta > 0 && dt > 0) {
            const inst = delta / (dt / 1000)
            task.speed = task.speed > 0 ? task.speed * 0.7 + inst * 0.3 : inst
            task.etaMs = etaMs(task.total, st.size, task.speed)
          } else if (delta < 0) {
            task.speed = 0
            task.etaMs = null
          }
          lastSize = st.size
          lastAt = now
          task.received = st.size
          task.updatedAt = now
        }
      }
      if (!totalTried && task.total === 0 && url) {
        totalTried = true
        const len = await this.probeTotal(url)
        const current = this.tasks.get(id)
        if (len > 0 && current === task && current.status === 'running') {
          current.total = len
          current.updatedAt = this.now()
        }
      }
    }
    const timer = setInterval(() => { tick().catch(() => {}) }, this.config.pollMs)
    timer.unref?.()
    this.pollTimers.set(id, timer)
  }

  /** Create a task from a shell job label if it looks like a download. */
  ingestJob(job, id) {
    const label = String(job?.label || '')
    if (!DOWNLOAD_CMD.test(label)) return
    const { url, out } = parseDownloadCmd(label)
    const literal = Boolean(out) && WIN_ABS.test(out)
    const task = {
      id,
      name: taskNameFrom(label, out, url),
      url,
      file: literal ? out : '',
      status: 'running',
      received: 0,
      total: 0,
      speed: 0,
      etaMs: null,
      detail: '',
      startedAt: typeof job.startedAt === 'number' ? job.startedAt : this.now(),
      updatedAt: this.now(),
      source: 'job',
    }
    this._add(task)
    this.trackJob(id, { file: literal ? out : '', url })
  }

  /** Handle a jobs event. Unknown event kinds are ignored. */
  async handleJobEvent(event) {
    const job = event?.job
    if (!job || !job.id) return
    const id = `job:${job.id}`
    if (event.type === 'registered') {
      if (!this.tasks.has(id)) this.ingestJob(job, id)
      return
    }
    if (event.type === 'stopping') {
      const t = this.tasks.get(id)
      if (t && t.status === 'running') {
        t.detail = '正在取消…'
        t.updatedAt = this.now()
      }
      return
    }
    if (event.type === 'removed') {
      if (this.tasks.has(id)) this._remove(id)
      return
    }
    if (event?.type === 'settled') {
      const t = this.tasks.get(id)
      if (!t || t.status !== 'running') return
      const outcome = jobOutcome(job)
      if (outcome === 'failed') {
        this._finish(t, 'failed', jobFailureDetail(job))
        return
      }
      if (outcome === 'done') {
        if (t.file) {
          try {
            const st = await this.fs.stat(t.file)
            if (st.isFile()) {
              t.received = st.size
              if (t.total === 0) t.total = st.size
            }
          } catch { /* keep last sampled size */ }
        }
        this._finish(t, 'done', '')
      }
      return
    }
  }

  /**
   * Stream a download to a temporary sibling file, then rename it into place.
   * Never overwrites an existing file: a free "name (1).ext" is chosen up front.
   */
  async runDownload(args, exec) {
    let url
    try { url = parseHttpUrl(args?.url).href } catch (error) {
      return { ok: false, code: 'INVALID_URL', message: error.message }
    }
    let requested
    try {
      requested = destinationFor(args, (name) => join(this.tmp(), name))
      if (!isAbsolute(requested)) throw new Error('保存路径必须是绝对路径')
    } catch (error) {
      return { ok: false, code: 'INVALID_PATH', message: error.message }
    }
    if (this.disposed) return { ok: false, code: 'DISPOSED', message: '插件已停止' }
    if (typeof this.fetchImpl !== 'function') return { ok: false, code: 'NO_FETCH', message: '当前环境不支持 fetch' }

    const id = `tool-${this.now().toString(36)}-${++this.seq}`
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    if (exec?.signal) {
      if (exec.signal.aborted) controller.abort()
      else exec.signal.addEventListener?.('abort', onAbort, { once: true })
    }
    this.controllers.set(id, controller)

    const maxBytes = this.config.maxBytes
    let target = requested
    let handle
    let part = ''
    const task = this._add({
      id,
      name: safeFilename(basename(requested)),
      url,
      file: requested,
      status: 'running',
      received: 0,
      total: 0,
      speed: 0,
      etaMs: null,
      detail: '',
      startedAt: this.now(),
      updatedAt: this.now(),
      source: 'download_file',
    })

    let received = 0
    let declared = 0
    let encoded = false
    let timedOut = false
    let last = this.now()
    let lastBytes = 0
    let response
    let connectTimer

    try {
      try {
        target = await availablePath(requested, async (p) => {
          try { await this.fs.stat(p); return true } catch (e) { if (e?.code === 'ENOENT') return false; throw e }
        })
      } catch (error) {
        throw new Error(`无法确定输出文件名：${error?.message || error}`)
      }
      task.name = basename(target)
      task.file = target

      // Bound only the wait for response headers; the body may legitimately take long.
      connectTimer = setTimeout(() => { timedOut = true; controller.abort() }, this.config.connectTimeoutMs)
      connectTimer.unref?.()
      try {
        response = await this.fetchImpl(url, { redirect: 'follow', signal: controller.signal })
      } finally {
        clearTimeout(connectTimer)
      }
      if (!response) throw new Error('没有收到响应')
      if (!response.ok) {
        try { await response.body?.cancel() } catch { /* ignore */ }
        const message = `下载失败：HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`
        task.detail = `HTTP ${response.status}`
        task.status = 'failed'
        task.updatedAt = this.now()
        this._scheduleExpiry(task)
        return { ok: false, code: 'HTTP_ERROR', status: response.status, message }
      }
      declared = contentLength(response.headers)
      encoded = isEncoded(response.headers)
      if (!encoded && declared > maxBytes) {
        try { await response.body?.cancel() } catch { /* ignore */ }
        throw new Error(`文件过大（${fmtBytes(declared)}），超过单次上限 ${fmtBytes(maxBytes)}`)
      }
      task.total = encoded ? 0 : declared
      task.updatedAt = this.now()

      await this.fs.mkdir(dirname(target), { recursive: true })
      const dir = dirname(target)
      const base = basename(target)
      part = join(dir, `.${base}.${id}.part`)
      handle = await this.fs.open(part, 'wx')

      if (response.body) {
        for await (const chunk of response.body) {
          if (controller.signal.aborted) {
            const err = new Error('已取消')
            err.name = 'AbortError'
            throw err
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          received += buf.length
          if (received > maxBytes) throw new Error(`已中止：超过 ${fmtBytes(maxBytes)} 上限`)
          await writeAll(handle, buf)
          const now = this.now()
          if (now - last >= this.config.flushMs) {
            const dt = (now - last) / 1000
            task.received = received
            if (dt > 0) {
              const inst = (received - lastBytes) / dt
              task.speed = task.speed > 0 ? task.speed * 0.7 + inst * 0.3 : inst
            }
            task.etaMs = etaMs(task.total, received, task.speed)
            task.updatedAt = now
            last = now
            lastBytes = received
          }
        }
      }

      if (!encoded && declared > 0 && received !== declared) {
        throw new Error(`连接提前结束：收到 ${fmtBytes(received)}，应为 ${fmtBytes(declared)}`)
      }

      await handle.close()
      handle = undefined
      // Re-check the destination in case another process created it during the download.
      // Publish atomically. Hard-linking refuses to replace an existing file,
      // so a racing process can never have its file overwritten.
      const exists = async (p) => {
        try { await this.fs.stat(p); return true } catch (e) { if (e?.code === 'ENOENT') return false; throw e }
      }
      let linked = false
      for (let attempt = 0; attempt < 10_000 && !linked; attempt++) {
        target = await availablePath(target, exists)
        try {
          await this.fs.link(part, target)
          linked = true
        } catch (e) {
          if (e?.code === 'EEXIST') continue
          // Filesystems without hard links (or a mocked fs) fall back to rename.
          target = await availablePath(target, exists)
          await this.fs.rename(part, target)
          linked = true
        }
      }
      if (!linked) throw new Error('找不到可用的输出文件名')
      try { await this.fs.unlink(part) } catch { /* link already owns the bytes */ }
      part = ''

      task.name = basename(target)
      task.file = target
      task.received = received
      task.total = encoded || declared === 0 ? received : declared
      task.status = 'done'
      task.speed = 0
      task.etaMs = null
      task.detail = ''
      task.updatedAt = this.now()
      this._scheduleExpiry(task)
      return { ok: true, message: `已下载 ${fmtBytes(received)} → ${target}`, bytes: received, path: target }
    } catch (error) {
      if (handle) { try { await handle.close() } catch { /* ignore */ } handle = undefined }
      if (part) { try { await this.fs.unlink(part) } catch { /* already removed */ } part = '' }
      const detail = timedOut ? '连接超时' : describeError(error, controller.signal)
      task.status = 'failed'
      task.received = received
      task.detail = detail
      task.speed = 0
      task.etaMs = null
      task.updatedAt = this.now()
      this._scheduleExpiry(task)
      return { ok: false, code: controller.signal.aborted ? 'ABORTED' : 'DOWNLOAD_FAILED', message: `下载失败：${detail}` }
    } finally {
      clearTimeout(connectTimer)
      this.controllers.delete(id)
      try { exec?.signal?.removeEventListener?.('abort', onAbort) } catch { /* ignore */ }
      // If dispose() aborted us before any response, make sure the task is terminal.
      if (task.status === 'running') {
        task.status = 'failed'
        task.detail = '插件已停止'
        task.speed = 0
        task.etaMs = null
        task.updatedAt = this.now()
        this._scheduleExpiry(task)
      }
    }
  }

  /**
   * Merge convention progress files (`<id>.json`) at most once per interval.
   * Files are untrusted input: only whitelisted, bounded fields are copied.
   */
  async mergeProgressFiles() {
    const now = this.now()
    if (now - this.lastProgressMerge < this.config.progressMergeIntervalMs) return
    this.lastProgressMerge = now
    let names
    try { names = await this.fs.readdir(this.progressDir) } catch { return }
    let count = 0
    for (const file of names) {
      if (!file.endsWith('.json')) continue
      if (++count > this.config.maxProgressFiles) break
      const full = join(this.progressDir, file)
      let obj
      try {
        const st = await this.fs.stat(full)
        if (!st.isFile() || st.size > 1_000_000) continue
        obj = JSON.parse(await this.fs.readFile(full, 'utf8'))
      } catch { continue }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
      if (typeof obj.id !== 'string' && typeof obj.id !== 'number') continue
      const rawId = String(obj.id).trim().slice(0, 120)
      if (!rawId) continue
      const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 120) : rawId
      const key = `file:${rawId}`
      const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0 ? obj.updatedAt : now
      const signature = `${full}\0${updatedAt}`
      if (this.ignoredProgress.has(signature)) continue
      const prev = this.tasks.get(key)
      if (prev && prev.source !== 'file') continue
      const status = obj.status === 'done' || obj.status === 'failed' ? obj.status : 'running'
      const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
      const isNew = !prev
      const task = prev || {
        id: key,
        startedAt: updatedAt,
        status: 'running',
        received: 0,
        total: 0,
        speed: 0,
        etaMs: null,
        detail: '',
        updatedAt,
        source: 'file',
      }
      task.name = name
      task.source = 'file'
      task.progressKey = full
      task.progressUpdatedAt = updatedAt
      task.received = num(obj.received)
      task.total = num(obj.total)
      task.speed = status === 'running' ? num(obj.speed) : 0
      task.etaMs = status === 'running' && typeof obj.etaMs === 'number' && Number.isFinite(obj.etaMs) && obj.etaMs >= 0 ? Math.round(obj.etaMs) : null
      task.status = status
      task.detail = status === 'failed' ? (typeof obj.detail === 'string' ? obj.detail.slice(0, 240) : '') : ''
      task.updatedAt = updatedAt
      if (status === 'running' && now - updatedAt > this.config.staleProgressMs) {
        // Remember this exact file revision: otherwise every poll would
        // "refresh" updatedAt and the stale task would never expire.
        this.ignoredProgress.add(signature)
        task.status = 'failed'
        task.detail = '进度文件长时间未更新'
        task.speed = 0
        task.etaMs = null
        task.updatedAt = now
      }
      if (isNew) this._add(task)
      if (task.status !== 'running') this._scheduleExpiry(task)
    }
  }

  /** Current tasks, newest first? Stable by start time, expired terminal records removed. */
  list() {
    this.sweepExpired()
    const out = []
    for (const [id, t] of this.tasks) {
      out.push(toPublicTask(t))
    }
    out.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))
    return out
  }

  async state() {
    await this.mergeProgressFiles()
    return { tasks: this.list(), now: this.now() }
  }
}
