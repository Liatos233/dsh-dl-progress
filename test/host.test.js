import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply, inject, name } from '../index.js'
import { DownloadManager } from '../lib/manager.js'

/** A small fake Cordis context recording effects; supports dispose. */
function makeContext() {
  const order = []
  const routes = []
  const tools = []
  let jobListener
  let jobDisposer
  const disposers = []
  const ctx = {
    logger: { warn() {} },
    effect(fn, label) {
      order.push(label)
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    webServer: {
      register(route) { routes.push(route); return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1) } },
    },
    tools: {
      register(tool) { tools.push(tool); return () => { const i = tools.indexOf(tool); if (i >= 0) tools.splice(i, 1) } },
    },
    jobs: { events: { subscribe(filter, listener) { jobListener = listener; jobDisposer = () => { jobListener = undefined }; return jobDisposer } } },
  }
  return {
    ctx, routes, tools, order,
    get jobListener() { return jobListener },
    dispose() { for (const d of disposers.splice(0).reverse()) d() },
  }
}

function makeRes() {
  const res = { headers: {}, headersSent: false, status: 0, body: '', ended: undefined,
    setHeader(k, v) { this.headers[k] = v },
    writeHead(status, headers = {}) { this.status = status; this.headersSent = true; Object.assign(this.headers, headers) },
    end(chunk) { this.ended = chunk },
  }
  return res
}

async function callRoute(route, method, url) {
  const res = makeRes()
  await route.handler({ method, url }, res)
  return res
}

async function withTemp(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dl-progress-host-'))
  try { return await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

test('host: metadata exports are stable', () => {
  assert.equal(name, 'dsh-dl-progress')
  assert.deepEqual(inject, ['webServer', 'jobs', 'tools'])
})

test('host: apply mounts route, tool and jobs observer inside effects', async () => withTemp(async (dir) => {
  const fake = makeContext()
  const manager = new DownloadManager({ progressDir: join(dir, 'no-progress'), config: { pollMs: 1_000_000 } })
  const returned = apply(fake.ctx, { manager })
  assert.equal(returned, manager)
  assert.equal(fake.routes.length, 1)
  assert.equal(fake.tools.length, 1)
  assert.equal(typeof fake.jobListener, 'function')
  assert.equal(fake.order.length, 4)

  // Route contract
  const route = fake.routes[0]
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/dsh-dl-progress')
  assert.equal(route.auth, 'required', 'state route must require normal login credentials')

  // JSON state
  let res = await callRoute(route, 'GET', '/dsh-dl-progress/state?x=1')
  assert.equal(res.status, 200)
  assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['Cache-Control'], 'no-store')
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff')
  const data = JSON.parse(res.ended)
  assert.ok(Array.isArray(data.tasks))
  assert.equal(typeof data.now, 'number')

  // HEAD has no body
  res = await callRoute(route, 'HEAD', '/dsh-dl-progress/state')
  assert.equal(res.status, 200)
  assert.equal(res.ended, undefined)

  // Root redirects to /state
  res = await callRoute(route, 'GET', '/dsh-dl-progress')
  assert.equal(res.status, 307)
  assert.equal(res.headers.Location, '/dsh-dl-progress/state')

  // Unknown path 404 JSON
  res = await callRoute(route, 'GET', '/dsh-dl-progress/nope')
  assert.equal(res.status, 404)
  assert.match(res.ended, /not_found/)

  // Wrong method 405 with Allow
  res = await callRoute(route, 'POST', '/dsh-dl-progress/state')
  assert.equal(res.status, 405)
  assert.equal(res.headers.Allow, 'GET, HEAD')

  // State failures are contained to a structured 500, not thrown at the host.
  manager.state = async () => { throw new Error('boom') }
  res = await callRoute(route, 'GET', '/dsh-dl-progress/state')
  assert.equal(res.status, 500)
  assert.match(res.ended, /state_unavailable/)

  // Tool contract
  const tool = fake.tools[0]
  assert.equal(tool.name, 'download_file')
  // ctx.tools.register takes raw JSON Schema (DSH 0.3 contract).
  assert.equal(tool.parameters.type, 'object')
  assert.equal(tool.parameters.properties.url.type, 'string')
  assert.deepEqual(tool.parameters.required, ['url'])
  assert.equal(tool.parameters.properties.path.type, 'string')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal(tool.output.schema.type, 'object')
  assert.equal(tool.output.schema.additionalProperties, true)
  assert.equal(typeof tool.output.schema.properties.ok, 'object')
  assert.deepEqual(tool.output.schema.required, ['ok'])
  assert.equal(typeof tool.output.render, 'function')
  assert.match(tool.output.render({}, { message: 'hi' })[0].text, /hi/)
  assert.equal(typeof tool.execute, 'function')

  // Jobs listener feeds the manager through events.
  fake.jobListener({ type: 'registered', job: { id: 'j1', label: 'git clone https://x.test/r', status: 'running', startedAt: 1 } })
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(manager.list().some((t) => t.id === 'job:j1'), true)
  fake.jobListener({ type: 'settled', job: { id: 'j1', label: 'git clone https://x.test/r', status: 'failed', detail: 'exit 1' } })
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(manager.list().find((t) => t.id === 'job:j1').status, 'failed')
  assert.match(manager.list().find((t) => t.id === 'job:j1').detail, /exit 1/)

  // Disposal removes registrations and makes the manager inert.
  fake.dispose()
  assert.equal(fake.routes.length, 0)
  assert.equal(fake.tools.length, 0)
  assert.equal(manager.disposed, true)
  assert.equal(manager.pollTimers.size, 0)
  assert.equal(manager.expiryTimers.size, 0)
  const after = await tool.execute({ url: 'https://127.0.0.1:1/x', path: join(dir, 'x') }, {})
  assert.equal(after.ok, false)
  assert.equal(after.code, 'DISPOSED')
}))

test('host: null/malformed jobs events and listener exceptions never escape', async () => withTemp(async (dir) => {
  const fake = makeContext()
  const manager = new DownloadManager({ progressDir: join(dir, 'p') })
  apply(fake.ctx, { manager })
  fake.jobListener(undefined)
  fake.jobListener({ type: 'registered', job: null })
  fake.jobListener({ type: 'registered', job: { id: 'x', label: 'git clone https://x.test/r', status: 'running' } })
  fake.jobListener({ type: 'settled', job: { id: 'x', label: 'x', status: 'completed', exitCode: 0 } })
  fake.jobListener({ type: 'settled', job: { id: 'x', label: 'x', status: 'completed', exitCode: 0 } }) // idempotent
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(manager.list().filter((t) => t.id === 'job:x').length, 1)
  fake.dispose()
}))

test('host: tool output stays valid after a real download via tool.execute', async () => withTemp(async (dir) => {
  // Use a tiny local server to exercise the registered tool end-to-end.
  const { createServer } = await import('node:http')
  const { readFile } = await import('node:fs/promises')
  const server = createServer((req, res) => { res.writeHead(200, { 'Content-Length': '5' }); res.end('hello') })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const fake = makeContext()
  const manager = new DownloadManager({ progressDir: join(dir, 'p') })
  apply(fake.ctx, { manager })
  try {
    const tool = fake.tools[0]
    const out = await tool.execute({ url: `${base}/hi.txt`, path: join(dir, 'hi.txt') }, {})
    assert.equal(out.ok, true)
    assert.equal(out.bytes, 5)
    assert.equal(await readFile(join(dir, 'hi.txt'), 'utf8'), 'hello')
    assert.equal(out.path, join(dir, 'hi.txt'))
  } finally {
    fake.dispose()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
}))
