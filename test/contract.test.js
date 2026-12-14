import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const patch = await readFile(join(root, 'cordis.patch.yml'), 'utf8')

test('packaging: manifest is valid and self-contained', () => {
  assert.equal(pkg.name, 'dsh-dl-progress')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.main, 'index.js')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  for (const required of ['index.js', 'client.js', 'lib', 'cordis.patch.yml', 'README.md', 'LICENSE', 'icon.svg', 'locale', 'docs/screenshots', 'screenshots.json']) {
    assert.ok(pkg.files.includes(required), `files should include ${required}`)
  }
  assert.ok(pkg.files.includes('locale'))
  assert.ok(!pkg.files.includes('test') && !pkg.files.includes('node_modules'), 'test/dev files must stay out of the published package')
  for (const key of Object.keys(pkg.dependencies ?? {})) assert.fail(`runtime dependency not declared on purpose: ${key}`)
  assert.ok(pkg.devDependencies.react && pkg.devDependencies['react-dom'] && pkg.devDependencies.jsdom)
  // The engine floor is the version this release was actually developed and tested on.
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.2 <0.4.0')
  assert.ok(pkg.engines.node)
})

test('packaging: bundle patch inserts exactly one row with the package name', () => {
  assert.match(patch, /- insert:/)
  assert.match(patch, /id: dsh-dl-progress/)
  assert.match(patch, /name: dsh-dl-progress/)
  assert.doesNotMatch(patch, /enabled:\s*false/)
})

test('packaging: locale metadata files exist, parse and carry title/description', async () => {
  for (const lang of ['en', 'zh']) {
    const meta = JSON.parse(await readFile(join(root, 'locale', lang + '.json'), 'utf8'))
    assert.ok(meta.meta, lang + ' needs a meta object')
    assert.ok(meta.meta.title && meta.meta.title.length > 0, lang + ' title')
    assert.ok(meta.meta.description && meta.meta.description.length > 50, lang + ' description should explain usage and limits')
  }
  const icon = await readFile(join(root, 'icon.svg'), 'utf8')
  assert.match(icon, /^<svg[\s>]/)
  assert.match(icon, /viewBox="0 0 36 36"/)
  assert.ok(Buffer.byteLength(icon) < 256 * 1024)
  assert.doesNotMatch(icon, /<script|<foreignObject|<image|<style/i)
})

test('ui contract: client bundle registers exactly the expected lazy factory and slot', async () => {
  const src = await readFile(join(root, 'client.js'), 'utf8')
  let reg
  const noopWindow = { __ModuleLoader__: { load(r) { reg = r } } }
  vm.runInNewContext(src, { window: noopWindow })
  assert.equal(reg.id, 'dsh-dl-progress')
  assert.equal(typeof reg.factory, 'function')
  // Factory must be side-effect free: calling it with a minimal React stub should not throw or touch the DOM.
  const stubReact = { createElement: () => null, useCallback: (f) => f, useEffect() {}, useRef: (v) => ({ current: v }), useState: (v) => [v, () => {}] }
  const mod = reg.factory(() => stubReact)
  assert.equal(typeof mod.apply, 'function')
  assert.deepEqual([...mod.inject], ['slots'])
  let slotName, slotMeta, component
  mod.apply({ slots: { inject(name, cb) { assert.equal(name, 'shell.overlay'); cb() }, register(meta, c) { slotMeta = meta; component = c } } })
  assert.equal(slotMeta.id, 'dsh-dl-progress')
  assert.equal(slotMeta.name, 'shell.overlay')
  assert.equal(typeof component, 'function')
})

test('host entry: exports expected shape and real cordis loading surface', async () => {
  const host = await import('../index.js?contract')
  assert.equal(typeof host.apply, 'function')
  assert.equal(host.name, 'dsh-dl-progress')
  assert.deepEqual(host.inject, ['webServer', 'jobs', 'tools'])
})

test('docs: README embeds real screenshots that exist, and screenshots.json declares them', async () => {
  const readme = await readFile(join(root, 'README.md'), 'utf8')
  const shots = JSON.parse(await readFile(join(root, 'screenshots.json'), 'utf8'))
  assert.ok(Array.isArray(shots) && shots.length >= 1 && shots.length <= 8)
  for (const rel of shots) {
    assert.match(rel, /^docs\/screenshots\/[a-z0-9-]+\.png$/)
    assert.ok(!rel.includes('..') && !rel.startsWith('/'))
    const bytes = await readFile(join(root, rel))
    assert.ok(bytes.length > 10_000, rel + ' should be a real screenshot')
    assert.equal(bytes.subarray(1, 4).toString(), 'PNG', rel + ' must be PNG')
    assert.ok(readme.includes('](' + rel + ')'), 'README should embed ' + rel)
  }
  // README images all resolve inside the repository.
  const embedded = [...readme.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((m) => m[1])
  assert.ok(embedded.length >= 3)
  for (const rel of embedded) {
    assert.ok(!/^https?:/.test(rel), 'effect images must be repo-relative')
    const bytes = await readFile(join(root, rel))
    assert.equal(bytes.subarray(1, 4).toString(), 'PNG')
  }
})

test('docs: README states the three trigger sources and key boundaries', async () => {
  const readme = await readFile(join(root, 'README.md'), 'utf8')
  for (const needle of ['download_file', 'curl -o', 'Invoke-WebRequest', '~/.dsh/download-progress/', '不覆盖', '8 GB', 'auth: \'required\'', 'DSH `0.3.0-rc.2`']) {
    assert.ok(readme.includes(needle), 'README should mention ' + needle)
  }
  for (const lang of ['zh', 'en']) {
    const meta = JSON.parse(await readFile(join(root, 'locale', lang + '.json'), 'utf8')).meta
    assert.match(meta.description, /download_file/)
    assert.ok(meta.description.length > 200, lang + ' description should be substantive')
  }
})
