import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, readdir } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { DownloadManager, parseDownloadCmd, taskNameFrom } from '../lib/manager.js'
import { availablePath, contentLength, contentRangeTotal, destinationFor, etaMs, fmtBytes, jobOutcome, jobFailureDetail, parseHttpUrl, toPublicTask } from '../lib/core.js'

const tickMs = (ms) => new Promise((r) => setTimeout(r, ms))

async function withServer(handler, run) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try { await run(`http://127.0.0.1:${port}`) } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

async function waitFor(fn, { timeout = 4000, interval = 10 } = {}) {
  const start = Date.now()
  let last
  while (Date.now() - start < timeout) {
    last = await fn()
    if (last) return last
    await tickMs(interval)
  }
  throw new Error('waitFor timed out')
}

async function withTemp(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dl-progress-test-'))
  try { return await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

function makeManager(extra = {}) {
  return new DownloadManager({ progressDir: join(tmpdir(), 'dsh-dl-progress-does-not-exist-' + Math.random()), ...extra })
}

async function readState(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

// ── core helpers ────────────────────────────────────────────────────────────

test('core: fmtBytes ranges', () => {
  assert.equal(fmtBytes(0), '0 B')
  assert.equal(fmtBytes(1023), '1023 B')
  assert.equal(fmtBytes(1024), '1.0 KB')
  assert.equal(fmtBytes(1024 * 1024), '1.0 MB')
  assert.equal(fmtBytes(1024 ** 3), '1.00 GB')
  assert.equal(fmtBytes('bad'), '0 B')
})

test('core: parseHttpUrl accepts only http(s)', () => {
  assert.equal(parseHttpUrl('https://example.com/a?x=1').href, 'https://example.com/a?x=1')
  assert.throws(() => parseHttpUrl('file:///c:/secret'), /只支持 http\(s\)/)
  assert.throws(() => parseHttpUrl('not a url'), /有效/)
  assert.throws(() => parseHttpUrl(''), /有效/)
})

test('core: destinationFor rejects relative paths and builds safe defaults', () => {
  assert.equal(destinationFor({ url: 'https://x.test/a', path: '/tmp/a.zip' }, () => '/def'), '/tmp/a.zip')
  assert.throws(() => destinationFor({ path: 'rel/a.zip' }, () => '/def'), /绝对路径/)
  assert.equal(destinationFor({ url: 'https://x.test/%E6%96%87%20%E4%BB%B6.zip' }, (n) => '/def/' + n), '/def/文 件.zip')
  assert.equal(destinationFor({ url: 'https://x.test/path/%2e%2e' }, (n) => '/def/' + n), '/def/download.bin')
  assert.equal(destinationFor({ url: 'https://x.test/a%2Fb%3Fc' }, (n) => '/def/' + n), '/def/a_b_c')
})

test('core: headers parsing is defensive', () => {
  const h = (o) => ({ get: (k) => o[k.toLowerCase()] ?? null })
  assert.equal(contentLength(h({ 'content-length': '10' })), 10)
  assert.equal(contentLength(h({ 'content-length': '0' })), 0)
  assert.equal(contentLength(h({ 'content-length': '-5' })), 0)
  assert.equal(contentLength(h({ 'content-length': 'abc' })), 0)
  assert.equal(contentLength(h({})), 0)
  assert.equal(contentRangeTotal(h({ 'content-range': 'bytes 0-0/1234' })), 1234)
  assert.equal(contentRangeTotal(h({ 'content-range': 'bytes */*' })), 0)
})

test('core: eta and job outcome rules', () => {
  assert.equal(etaMs(1000, 400, 100), 6000)
  assert.equal(etaMs(1000, 1000, 100), 0)
  assert.equal(etaMs(0, 0, 100), null)
  assert.equal(etaMs(1000, 0, 0), null)
  assert.equal(jobOutcome({ status: 'completed', exitCode: 0 }), 'done')
  assert.equal(jobOutcome({ status: 'completed' }), 'done')
  assert.equal(jobOutcome({ status: 'failed' }), 'failed')
  assert.equal(jobOutcome({ status: 'killed' }), 'failed')
  assert.equal(jobOutcome({ status: 'completed', exitCode: 2 }), 'failed')
  assert.equal(jobOutcome({ status: 'running' }), null)
  assert.equal(jobOutcome({ status: 'weird' }), 'failed')
  assert.match(jobFailureDetail({ status: 'completed', exitCode: 2 }), /退出码 2/)
  assert.match(jobFailureDetail({ status: 'killed' }), /取消/)
  assert.match(jobFailureDetail({ status: 'failed', detail: 'boom' }), /boom/)
})

test('core: public task shape never leaks path or url', () => {
  const pub = toPublicTask({ id: 'x', name: 'a.exe', url: 'https://secret.example/a?token=1', file: 'C:\\secret', received: 10, total: 20, status: 'running', speed: 5, etaMs: 100, startedAt: 1, updatedAt: 2, source: 'download_file', detail: 'x'.repeat(400) })
  assert.deepEqual(Object.keys(pub).sort(), ['detail', 'etaMs', 'id', 'name', 'received', 'source', 'speed', 'startedAt', 'status', 'total', 'updatedAt'])
  assert.equal(pub.url, undefined)
  assert.equal(pub.file, undefined)
  assert.equal(pub.detail.length, 240)
  assert.equal(pub.status, 'running')
})

test('core: availablePath picks the first free numbered name', async () => {
  const existing = new Set(['/d/a.txt', '/d/a (1).txt'])
  const out = await availablePath('/d/a.txt', async (p) => existing.has(p))
  assert.equal(out, '/d/a (2).txt')
  assert.equal(await availablePath('/d/new.txt', async () => false), '/d/new.txt')
  assert.equal(await availablePath('/d/.env', async (p) => p === '/d/.env'), '/d/.env (1)')
})

test('core: parseDownloadCmd handles curl/wget/IWR flags', () => {
  assert.deepEqual(parseDownloadCmd('curl -L -o "C:\\dl\\a.zip" https://x.test/a.zip'), { url: 'https://x.test/a.zip', out: 'C:\\dl\\a.zip' })
  // `-O` (capital) is remote-name; it is not matched by the `-o` output pattern.
  assert.equal(parseDownloadCmd('curl -O https://x.test/dir/b.bin?y=1').out, 'b.bin')
  assert.equal(parseDownloadCmd('Invoke-WebRequest -OutFile C:\\d\\c.msi -Uri https://x.test/c.msi').out, 'C:\\d\\c.msi')
  assert.equal(parseDownloadCmd('wget https://x.test/w.tar.gz').out, 'w.tar.gz')
  assert.equal(taskNameFrom('x', 'C:\\d\\report.pdf', 'https://x.test/a').slice(0, 20), 'report.pdf')
})

// ── manager: text download ───────────────────────────────────────────────────

test('manager: successful streamed download reports bytes and writes the file', async () => withTemp(async (dir) => {
  const body = Buffer.alloc(64 * 1024, 0x61)
  await withServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) })
    res.end(body)
  }, async (base) => {
    const m = makeManager()
    try {
      const file = join(dir, 'out.bin')
      const result = await m.runDownload({ url: `${base}/x/out.bin`, path: file })
      assert.equal(result.ok, true)
      assert.equal(result.bytes, body.length)
      assert.equal(result.path, file)
      assert.equal((await stat(file)).size, body.length)
      assert.deepEqual(await readdir(dir), ['out.bin'])
      const t = m.list().find((x) => x.id === result.path ? false : true)
      const state = await m.state()
      const task = state.tasks.find((x) => x.name === 'out.bin')
      assert.equal(task.status, 'done')
      assert.equal(task.received, body.length)
      assert.equal(task.total, body.length)
      assert.equal(task.speed, 0)
      assert.equal(task.etaMs, null)
      assert.equal(task.url, undefined)
      assert.equal(task.file, undefined)
    } finally { m.dispose() }
  })
}))

test('manager: unknown length becomes done with total=received', async () => withTemp(async (dir) => {
  const body = Buffer.alloc(12345, 0x62)
  await withServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' })
    res.end(body)
  }, async (base) => {
    const m = makeManager()
    try {
      const r = await m.runDownload({ url: `${base}/stream`, path: join(dir, 's.bin') })
      assert.equal(r.ok, true)
      const task = m.list().find((x) => x.name === 's.bin')
      assert.equal(task.status, 'done')
      assert.equal(task.received, 12345)
      assert.equal(task.total, 12345)
    } finally { m.dispose() }
  })
}))

test('manager: default path uses temp dir and URL filename', async () => withTemp(async (dir) => {
  const body = Buffer.from('hello temp')
  await withServer((req, res) => { res.writeHead(200, { 'Content-Length': String(body.length) }); res.end(body) }, async (base) => {
    const m = makeManager({ tmpDir: () => dir })
    try {
      const r = await m.runDownload({ url: `${base}/files/%E6%B5%8B%E8%AF%95.txt?x=1` })
      assert.equal(r.ok, true)
      assert.equal(r.path, join(dir, '测试.txt'))
      assert.equal(await readFile(r.path, 'utf8'), 'hello temp')
    } finally { m.dispose() }
  })
}))

test('manager: refuses to overwrite an existing destination', async () => withTemp(async (dir) => {
  const body = Buffer.from('new data')
  await withServer((req, res) => { res.writeHead(200, { 'Content-Length': String(body.length) }); res.end(body) }, async (base) => {
    const target = join(dir, 'keep.txt')
    await writeFile(target, 'old data')
    const m = makeManager()
    try {
      const r = await m.runDownload({ url: `${base}/keep.txt`, path: target })
      assert.equal(r.ok, true)
      assert.equal(r.path, join(dir, 'keep (1).txt'))
      assert.equal(await readFile(target, 'utf8'), 'old data')
      assert.equal(await readFile(r.path, 'utf8'), 'new data')
    } finally { m.dispose() }
  })
}))

test('manager: HTTP 404 fails without creating any file', async () => withTemp(async (dir) => {
  await withServer((req, res) => { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('nope') }, async (base) => {
    const m = makeManager()
    try {
      const r = await m.runDownload({ url: `${base}/missing`, path: join(dir, 'm.bin') })
      assert.equal(r.ok, false)
      assert.equal(r.code, 'HTTP_ERROR')
      assert.equal(r.status, 404)
      assert.match(r.message, /HTTP 404/)
      const task = m.list().find((x) => x.name === 'm.bin')
      assert.equal(task.status, 'failed')
      assert.match(task.detail, /HTTP 404/)
      assert.deepEqual(await readdir(dir), [])
    } finally { m.dispose() }
  })
}))

test('manager: truncated response is failed and leaves no partial file', async () => withTemp(async (dir) => {
  let mode = 'short'
  await withServer((req, res) => {
    res.writeHead(200, { 'Content-Length': '1000' })
    res.write(Buffer.alloc(300, 0x63))
    if (mode === 'short') res.socket.destroy()
    else res.end(Buffer.alloc(700, 0x63))
  }, async (base) => {
    const m = makeManager()
    try {
      const target = join(dir, 'short.bin')
      const r = await m.runDownload({ url: `${base}/x`, path: target })
      assert.equal(r.ok, false)
      assert.equal(r.code, 'DOWNLOAD_FAILED')
      const task = m.list().find((x) => x.name === 'short.bin')
      assert.equal(task.status, 'failed')
      assert.match(task.detail, /提前结束|连接|socket|aborted|terminated|fetch failed/i)
      assert.deepEqual(await readdir(dir), [])
      // exact length works
      mode = 'ok'
      const r2 = await m.runDownload({ url: `${base}/x`, path: target })
      assert.equal(r2.ok, true)
      assert.equal((await stat(target)).size, 1000)
    } finally { m.dispose() }
  })
}))

test('manager: 0-length file succeeds and produces no leftover part files', async () => withTemp(async (dir) => {
  await withServer((req, res) => { res.writeHead(200, { 'Content-Length': '0' }); res.end() }, async (base) => {
    const m = makeManager()
    try {
      const r = await m.runDownload({ url: `${base}/empty`, path: join(dir, 'e.bin') })
      assert.equal(r.ok, true)
      assert.equal(r.bytes, 0)
      assert.deepEqual(await readdir(dir), ['e.bin'])
      assert.equal(m.list()[0].status, 'done')
      assert.equal(m.list()[0].total, 0)
    } finally { m.dispose() }
  })
}))

test('manager: over-limit by Content-Length is rejected before writing', async () => withTemp(async (dir) => {
  await withServer((req, res) => { res.writeHead(200, { 'Content-Length': '500' }); res.end(Buffer.alloc(500)) }, async (base) => {
    const m = makeManager({ config: { maxBytes: 100 } })
    try {
      const r = await m.runDownload({ url: `${base}/big`, path: join(dir, 'big.bin') })
      assert.equal(r.ok, false)
      assert.match(r.message, /超过单次上限/)
      assert.equal(m.list()[0].status, 'failed')
      assert.deepEqual(await readdir(dir), [])
    } finally { m.dispose() }
  })
}))

test('manager: over-limit without Content-Length is aborted on the fly', async () => withTemp(async (dir) => {
  await withServer((req, res) => {
    res.writeHead(200, { 'Transfer-Encoding': 'chunked' })
    res.write(Buffer.alloc(80))
    res.write(Buffer.alloc(80))
    res.end()
  }, async (base) => {
    const m = makeManager({ config: { maxBytes: 100 } })
    try {
      const r = await m.runDownload({ url: `${base}/big`, path: join(dir, 'big.bin') })
      assert.equal(r.ok, false)
      assert.match(r.message, /超过/)
      assert.deepEqual(await readdir(dir), [])
      assert.equal(m.list()[0].status, 'failed')
    } finally { m.dispose() }
  })
}))

test('manager: abort signal cancels mid-download and cleans up', async () => withTemp(async (dir) => {
  await withServer((req, res) => {
    res.writeHead(200, { 'Content-Length': '5000' })
    res.write(Buffer.alloc(2048))
    // keep the response open
  }, async (base) => {
    const m = makeManager()
    try {
      const ac = new AbortController()
      const p = m.runDownload({ url: `${base}/slow`, path: join(dir, 'slow.bin') }, { signal: ac.signal })
      await tickMs(40)
      ac.abort()
      const r = await p
      assert.equal(r.ok, false)
      assert.equal(r.code, 'ABORTED')
      assert.equal(m.list()[0].status, 'failed')
      assert.match(m.list()[0].detail, /取消/)
      assert.deepEqual(await readdir(dir), [])
    } finally { m.dispose() }
  })
}))

test('manager: gzip response gives decoded length, not compressed content-length', async () => withTemp(async (dir) => {
  const { gzipSync } = await import('node:zlib')
  const body = Buffer.alloc(4000, 0x64)
  const gz = gzipSync(body)
  await withServer((req, res) => {
    res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': String(gz.length) })
    res.end(gz)
  }, async (base) => {
    const m = makeManager()
    try {
      const r = await m.runDownload({ url: `${base}/g.gz`, path: join(dir, 'g.bin') })
      assert.equal(r.ok, true)
      assert.equal(r.bytes, body.length)
      const t = m.list()[0]
      assert.equal(t.received, t.total)
      assert.equal(t.total, body.length)
    } finally { m.dispose() }
  })
}))

test('manager: invalid URLs/paths return structured tool errors', async () => {
  const m = makeManager()
  try {
    const a = await m.runDownload({ url: 'ftp://x/y' })
    assert.equal(a.ok, false)
    assert.equal(a.code, 'INVALID_URL')
    const b = await m.runDownload({ url: 'https://x.test/a', path: 'relative/a' })
    assert.equal(b.ok, false)
    assert.equal(b.code, 'INVALID_PATH')
  } finally { m.dispose() }
})

// ── manager: jobs observation ────────────────────────────────────────────────

test('manager: job failed/killed/completed exit codes map to statuses', async () => {
  const m = makeManager()
  try {
    await m.handleJobEvent({ type: 'registered', job: { id: 'a', label: 'curl -o C:\\x\\a.zip https://e.test/a.zip', status: 'running', startedAt: 100 } })
    assert.equal(m.list().length, 1)
    await m.handleJobEvent({ type: 'settled', job: { id: 'a', label: 'curl -o C:\\x\\a.zip https://e.test/a.zip', status: 'completed', exitCode: 0 } })
    assert.equal(m.list()[0].status, 'done')

    await m.handleJobEvent({ type: 'registered', job: { id: 'b', label: 'git clone https://e.test/repo.git', status: 'running' } })
    await m.handleJobEvent({ type: 'settled', job: { id: 'b', label: 'git clone https://e.test/repo.git', status: 'failed', detail: 'exit 128' } })
    assert.equal(m.list().find((t) => t.id === 'job:b').status, 'failed')
    assert.match(m.list().find((t) => t.id === 'job:b').detail, /exit 128/)

    await m.handleJobEvent({ type: 'registered', job: { id: 'c', label: 'wget https://e.test/f', status: 'running' } })
    await m.handleJobEvent({ type: 'settled', job: { id: 'c', label: 'wget https://e.test/f', status: 'killed' } })
    assert.equal(m.list().find((t) => t.id === 'job:c').status, 'failed')

    await m.handleJobEvent({ type: 'registered', job: { id: 'd', label: 'npm install', status: 'running' } })
    await m.handleJobEvent({ type: 'settled', job: { id: 'd', label: 'npm install', status: 'completed', exitCode: 3 } })
    assert.equal(m.list().find((t) => t.id === 'job:d').status, 'failed')

    await m.handleJobEvent({ type: 'registered', job: { id: 'e', label: 'Get-Content file.txt', status: 'running' } })
    assert.equal(m.list().find((t) => t.id === 'job:e'), undefined)

    await m.handleJobEvent({ type: 'registered', job: { id: 'f', label: 'x', status: 'completed' } })
    await m.handleJobEvent({ type: 'removed', job: { id: 'a', label: 'x', status: 'completed' } })
    assert.equal(m.list().find((t) => t.id === 'job:a'), undefined)
  } finally { m.dispose() }
})

test('manager: job file-size polling updates bytes and never stays running past max', async () => withTemp(async (dir) => {
  let now = 1000
  const m = makeManager({ now: () => now, config: { pollMs: 10, maxTrackMs: 1000 } })
  try {
    const file = join(dir, 'dl.bin')
    await writeFile(file, Buffer.alloc(10))
    await m.handleJobEvent({ type: 'registered', job: { id: 'p', label: `curl -o ${file} https://127.0.0.1:1/none.bin`, status: 'running' } })
    await tickMs(25)
    await writeFile(file, Buffer.alloc(40))
    await tickMs(25)
    const t = m.list().find((x) => x.id === 'job:p')
    assert.ok(t.received >= 40, `received was ${t.received}`)
    await m.handleJobEvent({ type: 'settled', job: { id: 'p', label: 'x', status: 'completed', exitCode: 0 } })
    assert.equal(m.list().find((x) => x.id === 'job:p').status, 'done')
    assert.equal(m.list().find((x) => x.id === 'job:p').received, 40)
  } finally { m.dispose() }
}))

test('manager: probeTotal only trusts 2xx and usable lengths', async () => {
  let headCode = 200
  let headLen = null
  let rangeVal = null
  await withServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(headCode, headLen == null ? {} : { 'Content-Length': String(headLen) })
      res.end()
    } else {
      res.writeHead(headLen == null && rangeVal ? 206 : 200, rangeVal ? { 'Content-Range': rangeVal } : {})
      res.end()
    }
  }, async (base) => {
    const m = makeManager()
    try {
      headLen = 1000
      assert.equal(await m.probeTotal(base + '/x'), 1000)
      headCode = 405; headLen = null; rangeVal = 'bytes 0-0/4242'
      assert.equal(await m.probeTotal(base + '/x'), 4242)
      rangeVal = null
      assert.equal(await m.probeTotal(base + '/x'), 0)
    } finally { m.dispose() }
  })
})

// ── manager: progress files ──────────────────────────────────────────────────

test('manager: progress files merge, whitelist fields, and expire', async () => withTemp(async (dir) => {
  let now = 10_000
  const progressDir = join(dir, 'progress')
  await mkdir(progressDir)
  await writeFile(join(progressDir, 'a.json'), JSON.stringify({ id: 'abc', name: 'pkg.zip', received: 5, total: 10, speed: 2, status: 'running', updatedAt: now, url: 'https://secret', file: 'C:\\secret' }))
  const timers = []
  const m = makeManager({ now: () => now, setTimeoutImpl: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h }, progressDir, config: { keepFinishedMs: 5000, progressMergeIntervalMs: 0 } })
  try {
    let state = await m.state()
    assert.equal(state.tasks.length, 1)
    assert.equal(state.tasks[0].id, 'file:abc')
    assert.equal(state.tasks[0].received, 5)
    assert.equal(state.tasks[0].url, undefined)
    assert.equal(state.tasks[0].file, undefined)
    // A running task is never expired; once it reports done it is kept for
    // keepFinishedMs and then removed by its own timer (no polling needed).
    now += 1000
    await writeFile(join(progressDir, 'a.json'), JSON.stringify({ id: 'abc', name: 'pkg.zip', received: 10, total: 10, status: 'done', updatedAt: now }))
    state = await m.state()
    assert.equal(state.tasks[0].status, 'done')
    assert.equal(timers.length, 1)
    now += 6000
    for (const h of timers.splice(0)) h.fn()
    assert.equal(m.list().length, 0)
    // ...and an unchanged stale progress file is not resurrected.
    state = await m.state()
    assert.equal(state.tasks.length, 0)
  } finally { m.dispose() }
}))

test('manager: stale progress files become failed; invalid ones ignored', async () => withTemp(async (dir) => {
  let now = 10_000_000
  const progressDir = join(dir, 'progress')
  await mkdir(progressDir)
  await writeFile(join(progressDir, 'old.json'), JSON.stringify({ id: 'old', name: 'old.bin', received: 5, total: 10, status: 'running', updatedAt: now - 999_999 }))
  await writeFile(join(progressDir, 'bad.json'), '{not json')
  await writeFile(join(progressDir, 'weird.json'), JSON.stringify({ id: { x: 1 }, name: 'x' }))
  await writeFile(join(progressDir, 'ok.json'), JSON.stringify({ id: 'ok', name: 'ok.bin', received: '10', total: -5, status: 'running', updatedAt: now }))
  const timers = []
  const m = makeManager({ now: () => now, setTimeoutImpl: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h }, progressDir, config: { progressMergeIntervalMs: 0 } })
  try {
    const tasks = (await m.state()).tasks
    assert.equal(tasks.length, 2)
    const old = tasks.find((t) => t.id === 'file:old')
    assert.equal(old.status, 'failed')
    assert.match(old.detail, /长时间未更新/)
    const ok = tasks.find((t) => t.id === 'file:ok')
    assert.equal(ok.received, 0)
    assert.equal(ok.total, 0)
    // Polling again must not refresh the stale task's timestamp forever:
    // it must still expire after the keep window, and must not resurrect.
    now += 30_000
    const again = (await m.state()).tasks
    assert.equal(again.find((t) => t.id === 'file:old'), undefined, 'stale task should expire even while its file remains on disk')
  } finally { m.dispose() }
}))

// ── manager: lifecycle ───────────────────────────────────────────────────────

test('manager: tasks expire without any state() request', async () => withTemp(async (dir) => {
  let now = 1000
  const timers = []
  const m = makeManager({ now: () => now, setTimeoutImpl: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h }, config: { keepFinishedMs: 200 } })
  try {
    await m.runDownload({ url: 'data:', path: join(dir, 'x') }).catch(() => {})
    await m.handleJobEvent({ type: 'registered', job: { id: 'z', label: 'git clone https://x.test/r', status: 'running' } })
    await m.handleJobEvent({ type: 'settled', job: { id: 'z', label: 'git clone https://x.test/r', status: 'completed', exitCode: 0 } })
    assert.equal(m.list().length, 1)
    now += 100
    for (const h of timers.splice(0)) h.fn()
    assert.equal(m.tasks.size, 1, 'not expired before the keep window ends')
    now += 150
    for (const h of timers.splice(0)) h.fn()
    assert.equal(m.tasks.size, 0)
  } finally { m.dispose() }
}))

test('manager: task cap evicts oldest finished only', async () => {
  const m = makeManager({ config: { maxTasks: 3, keepFinishedMs: 1_000_000 } })
  try {
    for (const id of ['a', 'b']) {
      await m.handleJobEvent({ type: 'registered', job: { id, label: 'git clone https://x.test/r', status: 'running' } })
      await m.handleJobEvent({ type: 'settled', job: { id, label: 'git clone https://x.test/r', status: 'completed', exitCode: 0 } })
    }
    await m.handleJobEvent({ type: 'registered', job: { id: 'live', label: 'git clone https://x.test/r', status: 'running' } })
    const list = m.list()
    assert.equal(list.length, 3)
    assert.ok(list.some((t) => t.id === 'job:live'))
  } finally { m.dispose() }
})
