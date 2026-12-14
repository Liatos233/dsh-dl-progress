import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { JSDOM } from 'jsdom'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = await readFile(join(here, '..', 'client.js'), 'utf8')
const tick = (ms) => new Promise((r) => setTimeout(r, ms))
// React 19 requires this flag for `act` to flush effects in a test environment.
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)) }) }

/**
 * Create a jsdom browser-like environment, install React and the production
 * module-loader shim, evaluate client.js, and return the registered factory.
 */
function setup({ baseURI, hidden = false } = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="app"></div></body></html>', {
    url: baseURI || 'http://127.0.0.1:58987/',
    pretendToBeVisual: true,
  })
  const { window } = dom
  if (hidden) Object.defineProperty(window.document, 'hidden', { configurable: true, get: () => true })
  let registration
  window.__ModuleLoader__ = { load(reg) { registration = reg } }
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = window
  globalThis.document = window.document
  // Evaluate the bundle inside the jsdom realm. React is provided by the host.
  const run = new window.Function('require', clientSource)
  run((name) => {
    if (name === 'react') return React
    throw new Error('unexpected client require: ' + name)
  })
  return {
    dom, window, registration,
    cleanup() {
      dom.window.close()
      globalThis.window = prevWindow
      globalThis.document = prevDocument
    },
  }
}

/** Register the client plugin against a fake slot service. */
function install(registration, ReactRuntime = React) {
  const registered = []
  const slots = { inject(key, cb) { assert.equal(key, 'shell.overlay'); return cb() }, register(meta, component) { registered.push({ meta, component }); return () => {} } }
  // The production component is created with the host React. Swap the captured
  // `react` binding by evaluating again when a different runtime is needed is
  // unnecessary here; registration only needs the module table.
  const plugin = registration.factory((name) => { if (name === 'react') return ReactRuntime; throw new Error(name) })
  plugin.apply({ slots })
  return { plugin, registered }
}

/** Fake fetch that serves a queue or callback and records calls. */
function fetchMock(responder) {
  const calls = []
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts, at: Date.now() })
    if (opts.signal?.aborted) throw new domAbort()
    return responder(url, calls.length, opts)
  }
  fn.calls = calls
  return fn
}

function domAbort() { const e = new Error('aborted'); e.name = 'AbortError'; return e }

function jsonResponse(data, { status = 200 } = {}) {
  return { ok: status >= 200 && status < 300, status, async json() { return data }, async text() { return JSON.stringify(data) }, body: { async cancel() {} } }
}

async function renderRegistered(registered, { autoFetch } = {}) {
  const { window } = globalThis
  const oldFetch = window.fetch
  const oldGlobalFetch = globalThis.fetch
  // The bundle runs in the jsdom window realm, but Node 24 also exposes a
  // global fetch; install the mock on both so the test never hits the network.
  if (autoFetch) { window.fetch = autoFetch; globalThis.fetch = autoFetch }
  const container = window.document.getElementById('app')
  let root
  await act(async () => { root = createRoot(container); root.render(React.createElement(registered[0].component)) })
  return {
    container, window,
    async unmount() { await act(async () => root.unmount()); window.fetch = oldFetch; globalThis.fetch = oldGlobalFetch },
  }
}

test('client registers into shell.overlay without touching the DOM at factory time', () => {
  const env = setup()
  try {
    const { registration, window } = env
    assert.equal(registration.id, 'dsh-dl-progress')
    assert.equal(typeof registration.factory, 'function')
    assert.equal(window.document.querySelector('[id^="dsh-dl-progress"]'), null)
    const { plugin, registered } = install(registration)
    assert.equal(registered.length, 1)
    assert.equal(registered[0].meta.name, 'shell.overlay')
    assert.equal(registered[0].meta.id, 'dsh-dl-progress')
    assert.equal(typeof registered[0].component, 'function')
    assert.deepEqual(plugin.inject, ['slots'])
    assert.equal(window.document.querySelector('[id^="dsh-dl-progress"]'), null, 'registration must not mutate the DOM either')
  } finally { env.cleanup() }
})

test('client shows nothing when there are no tasks', async () => {
  const env = setup()
  try {
    const { registered } = install(env.registration)
    const f = fetchMock(async () => jsonResponse({ tasks: [] }))
    const view = await renderRegistered(registered, { autoFetch: f })
    await flush()
    assert.equal(f.calls.length, 1)
    assert.equal(view.container.querySelector('#dsh-dl-progress-root'), null)
    assert.equal(view.window.document.body.textContent, '')
    await view.unmount()
  } finally { env.cleanup() }
})

test('client renders running, done and failed cards with error details', async () => {
  const env = setup()
  try {
    const { registered } = install(env.registration)
    const tasks = [
      { id: 'a', name: 'report.pdf', status: 'running', received: 512 * 1024, total: 1024 * 1024, speed: 1024 * 1024, etaMs: 3200, startedAt: 1, detail: '' },
      { id: 'b', name: 'done.zip', status: 'done', received: 1000, total: 1000, speed: 0, etaMs: null, startedAt: 2, detail: '' },
      { id: 'c', name: 'broken.iso', status: 'failed', received: 100, total: 500, speed: 0, etaMs: null, startedAt: 3, detail: '连接提前结束：收到 100 B，应为 500 B' },
    ]
    const f = fetchMock(async () => jsonResponse({ tasks }))
    const view = await renderRegistered(registered, { autoFetch: f })
    await flush()
    const root = view.container.querySelector('#dsh-dl-progress-root')
    assert.ok(root)
    const panel = root.querySelector('.dlp-panel')
    assert.equal(panel.getAttribute('role'), 'region')
    assert.equal(panel.getAttribute('aria-label'), '下载任务')
    assert.match(panel.textContent, /1 个进行中 · 2 个已结束/)
    const cards = [...root.querySelectorAll('.dlp-card')]
    assert.equal(cards.length, 3)
    // running card
    assert.match(cards[0].textContent, /report\.pdf/)
    assert.match(cards[0].textContent, /50%/)
    assert.match(cards[0].textContent, /1\.0 MB\/s/)
    assert.match(cards[0].textContent, /剩 3 秒/)
    const bar = cards[0].querySelector('[role="progressbar"]')
    assert.equal(bar.getAttribute('aria-valuenow'), '50')
    assert.match(cards[0].querySelector('.dlp-fill').style.width, /50%/)
    // done card: label + 100% + green class; no speed
    assert.match(cards[1].textContent, /已完成/)
    // A normal sized completed task shows done and 100%.
    assert.match(cards[1].textContent, /100%/)
    assert.ok(cards[1].querySelector('.dlp-state.is-done'))
    assert.equal(cards[1].querySelector('.dlp-stripe'), null)
    // failed card keeps error detail visible and red
    assert.match(cards[2].textContent, /失败/)
    assert.ok(cards[2].querySelector('.dlp-state.is-failed'))
    assert.match(cards[2].querySelector('.dlp-detail').textContent, /连接提前结束/)
    await view.unmount()
  } finally { env.cleanup() }
})

test('client uses indeterminate stripe for unknown total and never animates done/failed', async () => {
  const env = setup()
  try {
    const { registered } = install(env.registration)
    const tasks = [
      { id: 'u', name: 'unknown.bin', status: 'running', received: 123, total: 0, speed: 0, etaMs: null, startedAt: 1 },
      { id: 'd', name: 'zero-done.txt', status: 'done', received: 0, total: 0, speed: 0, etaMs: null, startedAt: 2 },
      { id: 'f', name: 'zero-fail.txt', status: 'failed', received: 0, total: 0, speed: 0, etaMs: null, startedAt: 3, detail: 'HTTP 404' },
      { id: 'e', name: 'empty-done', status: 'done', received: 0, total: 0, startedAt: 4 },
    ]
    const f = fetchMock(async () => jsonResponse({ tasks }))
    const view = await renderRegistered(registered, { autoFetch: f })
    await flush()
    const cards = [...view.container.querySelectorAll('.dlp-card')]
    assert.ok(cards[0].querySelector('.dlp-stripe'), 'running unknown size gets indeterminate bar')
    assert.match(cards[0].textContent, /下载中/)
    assert.match(cards[0].textContent, /123 B/)
    assert.equal(cards[0].querySelector('.dlp-fill'), null)
    for (const idx of [1, 3]) {
      assert.equal(cards[idx].querySelector('.dlp-stripe'), null, 'terminal tasks must never show the animated stripe')
      assert.equal(cards[idx].querySelector('.dlp-fill').style.width, '100%')
    }
    assert.match(cards[1].textContent, /已完成/)
    // A zero-byte task has no meaningful percentage; it is labelled done.
    assert.doesNotMatch(cards[1].textContent, /100%/)
    assert.equal(cards[2].querySelector('.dlp-stripe'), null, 'failed task must not animate as if still downloading')
    assert.equal(cards[2].querySelector('.dlp-fill.is-failed').style.width, '0%')
    assert.ok(cards[2].querySelector('.dlp-fill.is-failed'))
    assert.ok(cards[2].querySelector('.dlp-detail'))
    await view.unmount()
  } finally { env.cleanup() }
})

test('client renders hostile task names as text, never HTML', async () => {
  const env = setup()
  try {
    const { registered } = install(env.registration)
    const evil = '<img src=x onerror="window.__pwned=1">'
    const tasks = [{ id: 'x', name: evil, status: 'running', received: 1, total: 10, startedAt: 1, detail: evil }]
    const f = fetchMock(async () => jsonResponse({ tasks }))
    const view = await renderRegistered(registered, { autoFetch: f })
    await flush()
    assert.equal(view.window.__pwned, undefined)
    assert.equal(view.window.document.querySelector('img'), null)
    assert.ok(view.window.document.body.textContent.includes(evil))
    await view.unmount()
  } finally { env.cleanup() }
})

test('client polls with backoff when idle, faster while running, and stops on hidden/unmount', async () => {
  const env = setup()
  try {
    const { registered } = install(env.registration)
    let tasks = [{ id: 'a', name: 'big.bin', status: 'running', received: 1, total: 100, startedAt: 1 }]
    const f = fetchMock(async () => jsonResponse({ tasks }))
    const view = await renderRegistered(registered, { autoFetch: f })
    await flush()
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].url, '/dsh-dl-progress/state')
    assert.equal(f.calls[0].opts.credentials, 'same-origin')
    assert.equal(f.calls[0].opts.cache, 'no-store')
    // running -> ~700ms
    await tick(760)
    assert.ok(f.calls.length >= 2, 'running task should poll again after ~700ms')
    // The first gap includes the initial render; a later gap measures scheduling.
    await tick(760)
    assert.ok(f.calls.length >= 3)
    const gapRunning = f.calls[2].at - f.calls[1].at
    assert.ok(gapRunning >= 600 && gapRunning < 1000, `running poll gap was ${gapRunning}ms`)
    // done -> idle ~1200ms
    tasks = [{ id: 'a', name: 'big.bin', status: 'done', received: 100, total: 100, startedAt: 1 }]
    // Wait for the next response to actually deliver the `done` state.
    const deadline = Date.now() + 2000
    while (f.calls.length < 4 && Date.now() < deadline) await tick(20)
    assert.ok(f.calls.length >= 4)
    const n = f.calls.length
    await tick(900)
    assert.equal(f.calls.length, n, 'no fast poll while idle')
    await tick(500)
    assert.ok(f.calls.length > n, 'idle poll happened after >=1200ms')
    const gapIdle = f.calls[n].at - f.calls[n - 1].at
    assert.ok(gapIdle >= 1100, `idle poll gap was ${gapIdle}ms`)
    // hidden tab: no requests while hidden
    Object.defineProperty(view.window.document, 'hidden', { configurable: true, get: () => true })
    view.window.document.dispatchEvent(new view.window.Event('visibilitychange'))
    const h = f.calls.length
    await tick(1400)
    assert.equal(f.calls.length, h)
    // visible: one immediate tick
    Object.defineProperty(view.window.document, 'hidden', { configurable: true, get: () => false })
    view.window.document.dispatchEvent(new view.window.Event('visibilitychange'))
    await tick(50)
    assert.equal(f.calls.length, h + 1)
    // unmount stops polling
    await view.unmount()
    const u = f.calls.length
    await tick(1500)
    assert.equal(f.calls.length, u)
  } finally { env.cleanup() }
})

test('client falls back to a base-relative route per request, keeping last known tasks', async () => {
  // Simulate a sub-path deployment: document.baseURI ends in /prefix/.
  const env = setup({ baseURI: 'http://127.0.0.1:58987/prefix/' })
  try {
    const { registered } = install(env.registration)
    const good = [{ id: 'a', name: 'x.bin', status: 'running', received: 1, total: 2, startedAt: 1 }]
    let mode = 'ok'
    const f = fetchMock(async (url, n) => {
      if (mode === 'ok') return jsonResponse({ tasks: good })
      if (mode === 'down') throw new Error('network down')
      if (mode === 'abs404') return jsonResponse({ error: 'not_found' }, { status: 404 })
      throw new Error('unexpected')
    })
    const view = await renderRegistered(registered, { autoFetch: f })
    await flush()
    assert.equal(f.calls[0].url, '/dsh-dl-progress/state')
    // absolute route is 404 -> fallback relative path is tried in the same tick
    mode = 'abs404'
    await tick(760)
    const urls = f.calls.map((c) => c.url)
    assert.ok(urls.includes('/prefix/dsh-dl-progress/state'), 'subpath fallback should be attempted')
    // the next tick resumes from the working candidate (not stuck on the broken one)
    mode = 'ok'
    await tick(760)
    const last2 = f.calls.slice(-1)[0]
    assert.equal(last2.url, '/dsh-dl-progress/state', 'fallback is not permanent: tries the primary route again')
    // total outage keeps the last known card and shows offline after >=2 failures
    mode = 'down'
    await tick(2900)
    const root = view.container.querySelector('#dsh-dl-progress-root')
    assert.ok(root, 'panel keeps last known tasks during an outage')
    assert.match(root.textContent, /x\.bin/)
    assert.match(root.textContent, /暂时无法获取下载状态/)
    // recovery clears the warning
    mode = 'ok'
    await tick(1400)
    assert.equal(view.container.querySelector('.dlp-offline'), null)
    await view.unmount()
  } finally { env.cleanup() }
})

test('client collapse button hides cards but header stays; state is local', async () => {
  const env = setup()
  try {
    const { registered } = install(env.registration)
    const tasks = [{ id: 'a', name: 'x.bin', status: 'running', received: 1, total: 2, startedAt: 1 }]
    const f = fetchMock(async () => jsonResponse({ tasks }))
    const view = await renderRegistered(registered, { autoFetch: f })
    await flush()
    const btn = view.container.querySelector('.dlp-toggle')
    assert.equal(btn.getAttribute('aria-expanded'), 'true')
    assert.equal(view.container.querySelectorAll('.dlp-card').length, 1)
    await act(async () => { btn.click() })
    assert.equal(view.container.querySelector('.dlp-toggle').getAttribute('aria-expanded'), 'false')
    assert.equal(view.container.querySelectorAll('.dlp-card').length, 0)
    assert.match(view.container.querySelector('.dlp-panel').textContent, /下载任务/)
    await act(async () => { view.container.querySelector('.dlp-toggle').click() })
    assert.equal(view.container.querySelectorAll('.dlp-card').length, 1)
    await view.unmount()
  } finally { env.cleanup() }
})

test('client styles use only DSH theme tokens (no hardcoded palette outside fallbacks)', async () => {
  const env = setup()
  try {
    const { registered } = install(env.registration)
    const f = fetchMock(async () => jsonResponse({ tasks: [{ id: 'a', name: 'x', status: 'running', received: 1, total: 2, startedAt: 1 }] }))
    const view = await renderRegistered(registered, { autoFetch: f })
    await flush()
    const css = view.container.querySelector('#dsh-dl-progress-root style').textContent
    for (const token of ['--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-border-l1', '--dsw-alias-brand-primary', '--dsw-alias-state-success-primary', '--dsw-alias-state-error-primary', '--dsw-alias-state-warn-primary']) {
      assert.ok(css.includes(token), 'CSS should use ' + token)
    }
    assert.ok(css.includes('prefers-reduced-motion'))
    assert.ok(css.includes('max-height:min(60vh,520px)'))
    // The component renders through React only; no legacy DOM mutation.
    assert.ok(!/document\.createElement|appendChild|innerHTML/.test(clientSource))
    await view.unmount()
  } finally { env.cleanup() }
})
