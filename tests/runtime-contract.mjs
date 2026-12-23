// Integration against the installed DSH. Only synthetic in-memory settings and
// credentials are used; the loopback listener is ephemeral and closes below.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as plugin from '../lib/index.js'

assert.ok(process.env.DSH_INSTALL_DIR, 'DSH_INSTALL_DIR must select the installation under test')
const requireInstalled = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
const installed = async (name) => import(pathToFileURL(requireInstalled.resolve(name)).href)
const { Context, Service } = await installed('@deepseek-ai/cordis')
const { WebServer } = await installed('@deepseek-ai/dsh-host-webserver')
const connectionPlugin = await installed('@deepseek-ai/dsh-client-connection')
const { ModelController } = await installed('@deepseek-ai/dsh-api-settings-controller')
const { createRuntimeResolution, evaluatePluginCompatibility, getDshRuntimeVersion, loadProfileDirectory, readBundlePatches } = await installed('@deepseek-ai/dsh-app-boot')
const { resolveRetryPolicy, AssistantStreamAccumulator } = await installed('@deepseek-ai/dsh-llm')
const retryExecutor = await installed('@deepseek-ai/dsh-llm-retry')
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
assert.equal(evaluatePluginCompatibility(manifest), undefined, 'installed runtime must accept the manifest')
assert.notEqual(evaluatePluginCompatibility(manifest, {}, '0.2.2-rc.1'), undefined)
assert.equal(evaluatePluginCompatibility(manifest, {}, '0.2.2-rc.2'), undefined)
assert.equal(evaluatePluginCompatibility(manifest, {}, '0.3.0-rc.3'), undefined)
console.log(`PASS manifest gate: DSH ${getDshRuntimeVersion()}`)

// Renaming the npm package must not require editing the user's old link alias.
// Only two fresh fixture profiles are written; no existing profile is opened.
const temporaryHome = await mkdtemp(path.join(tmpdir(), 'dsh-retry-contract-'))
try {
  const packageDir = fileURLToPath(new URL('..', import.meta.url))
  const installAnchor = path.join(process.env.DSH_INSTALL_DIR, 'package.json')
  for (const alias of ['dsh-auto-retry', '@amer994/dsh-auto-retry']) {
    const dir = path.join(temporaryHome, 'profiles', alias === 'dsh-auto-retry' ? 'legacy' : 'scoped')
    const link = path.join(dir, 'node_modules', alias)
    await mkdir(path.dirname(link), { recursive: true })
    await symlink(packageDir, link, process.platform === 'win32' ? 'junction' : 'dir')
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({
      private: true, dependencies: { [alias]: `link:${packageDir}` }, dsh: { profile: { bundles: [alias] } },
    }))
    const profile = loadProfileDirectory('runtime-contract', dir, installAnchor)
    assert.deepEqual(profile.skippedBundles, [])
    const patches = readBundlePatches('runtime-contract', { dir, installAnchor }, profile)
    assert.equal(patches[0].insert[0].id, 'auto-retry', 'existing config namespace must stay stable')
    assert.equal(patches[0].insert[0].name, '@amer994/dsh-auto-retry')
    const resolution = await createRuntimeResolution({ installAnchor, profile, home: temporaryHome })
    assert.ok(resolution.localPackageNames.includes(alias), `${alias}: the profile alias must be present in the runtime table`)
    const resolvedEntry = resolution.entries.find((entry) => entry.name === manifest.name && entry.scope === 'profile')
    if (alias !== manifest.name) {
      assert.ok(resolvedEntry, `${alias}: app-boot must retain the scoped package in profile resolution`)
      assert.equal(await realpath(resolvedEntry.packageDir), await realpath(packageDir))
    }
    const selected = alias === manifest.name
      ? path.join(dir, 'node_modules', manifest.name)
      : resolvedEntry.packageDir
    assert.ok(selected, `${alias}: scoped entry must resolve even under the old link alias`)
    assert.equal(await realpath(selected), await realpath(packageDir))
    const resolvedPlugin = await import(pathToFileURL(path.join(selected, manifest.main)).href)
    assert.equal(resolvedPlugin.name, 'auto-retry')
  }
  console.log('PASS isolated app-boot profile/runtime table: scoped Host package, legacy link alias, stable auto-retry entry id; Host entry imported by resolved path')
} finally {
  assert.equal(path.dirname(temporaryHome), path.resolve(tmpdir()))
  assert.ok(path.basename(temporaryHome).startsWith('dsh-retry-contract-'))
  await rm(temporaryHome, { recursive: true, force: true })
}

const memory = {
  mutations: 0,
  reads: 0,
  value: { providers: { synthetic: { retryPolicy: structuredClone(plugin.PRESETS.normal) } } },
}
class Settings extends Service {
  constructor(ctx) { super(ctx, 'settings') }
  configure() { return () => {} }
  describe() { return [{ ns: 'llm-pi-ai', revision: 0, value: memory.value }] }
  async mutate(ns, ops, revision) {
    assert.equal(ns, 'llm-pi-ai')
    assert.equal(revision, 0)
    assert.deepEqual(ops.map((op) => op.path), [['providers', 'synthetic', 'retryPolicy']])
    memory.mutations += 1
    memory.value.providers.synthetic.retryPolicy = structuredClone(ops[0].value)
  }
}
class Catalog extends Service {
  constructor(ctx) { super(ctx, 'modelController') }
  async catalog() {
    memory.reads += 1
    // Real production catalog method, with only the model discovery boundary
    // substituted. No real provider endpoint or credential store is consulted.
    return ModelController.prototype.catalog.call({ ctx: {
      get: () => undefined,
      agentDefaultModel: { currentSelection: () => ({ provider: 'synthetic', model: 'm' }) },
      llm: {
        listProviders: () => [{ id: 'synthetic', name: 'Test provider' }],
        listModels: async () => [{ id: 'm', name: 'Test model' }],
        resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } }),
      },
    } })
  }
}
const root = new Context()
try {
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0, compression: 'none' })
  await root.plugin(connectionPlugin, { trustedHosts: [] })
  await root.plugin(Settings)
  await root.plugin(Catalog)
  await root.plugin(Object.assign((ctx) => {
    const connection = ctx.get('connection')
    const owner = connection.createPeer({ principal: { kind: 'owner' } })
    const reader = connection.createPeer({ principal: { kind: 'runtime-test-reader' } })
    return connection.authentication.register({
      authenticate(request) {
        const headers = request.headers
        const value = headers instanceof Headers ? headers.get('authorization') : headers.authorization
        if (value === 'Bearer runtime-test-owner') return owner
        if (value === 'Bearer runtime-test-reader') return reader
        return undefined
      },
    })
  }, { inject: ['connection', 'connection:authentication'] }))
  await root.plugin(plugin, { patience: 'long', scanOnBoot: false })
  const origin = root.get('webServer').getOrigin()
  const send = async (endpoint, kind, options = {}) => fetch(origin + '/api/auto-retry/' + endpoint, {
    ...options,
    headers: {
      ...(kind ? { authorization: `Bearer runtime-test-${kind}` } : {}),
      ...options.headers,
    },
    signal: AbortSignal.timeout(5000),
  })
  for (const endpoint of ['version', 'catalog', 'apply']) {
    const options = endpoint === 'apply' ? { method: 'POST' } : {}
    const anonymous = await send(endpoint, null, options)
    assert.equal(anonymous.status, 401, endpoint)
    await anonymous.text()
    const reader = await send(endpoint, 'reader', options)
    assert.equal(reader.status, 403, endpoint)
    await reader.text()
  }
  assert.equal(memory.mutations, 0)
  assert.equal(memory.reads, 0)
  const hostile = await send('apply', 'owner', { method: 'POST', headers: { origin: 'https://hostile.invalid' } })
  assert.equal(hostile.status, 403)
  await hostile.text()
  assert.equal(memory.mutations, 0)
  const version = await send('version', 'owner')
  assert.equal(version.status, 200)
  assert.equal((await version.json()).current, manifest.version)
  const catalog = await send('catalog', 'owner')
  assert.equal(catalog.status, 200)
  const body = await catalog.json()
  assert.equal(body.groups[0].models[0].reasoning.defaultEffort, 'high')
  assert.deepEqual(body.default, { provider: 'synthetic', model: 'm' })
  const applied = await send('apply', 'owner', { method: 'POST' })
  assert.equal(applied.status, 200)
  assert.equal((await applied.json()).ok, true)
  assert.equal(memory.mutations, 1)
  assert.equal(memory.value.providers.synthetic.retryPolicy.maxRetries, 40)
  const wrongMethod = await send('apply', 'owner')
  assert.equal(wrongMethod.status, 405)
  await wrongMethod.text()
  console.log('PASS actual WebServer/Connection HTTP: anonymous 401, non-owner 403, hostile Origin 403, owner version/catalog/apply 200, method 405')
} finally {
  await root.fiber.dispose()
}

async function executeRetry(preset) {
  const events = []
  let handler, eventName, definition, state = {}
  const dispose = []
  const session = { append(type, data) { events.push({ type, data }); state = definition.apply(state, { type, data }) } }
  const ctx = {
    fiber: { uid: 1 }, logger: { warn() {} },
    on(name, listener) {
      assert.ok(['agent/request-error', 'agent/request-finish'].includes(name), `unknown retry contract: ${name}`)
      assert.equal(handler, undefined, 'retry executor should register one recovery listener')
      eventName = name
      handler = listener
      return () => {}
    },
    effect(run) { dispose.push(run()) },
    sessionProjections: { async register(def) { definition = def; return { stateOf: () => state } } },
  }
  await retryExecutor.apply(ctx, {}, { random: () => 0.5 })
  try {
    const policy = { ...resolveRetryPolicy(plugin.PRESETS[preset]), initialDelayMs: 1, maxDelayMs: 1 }
    const failure = { code: 'INVALID_TOOL_ARGUMENTS', message: 'synthetic invalid tool JSON' }
    const base = { agent: { session }, turn: 1, step: 1, retryPolicy: policy, signal: new AbortController().signal }
    const result = await handler({
      ...base,
      ...(eventName === 'agent/request-finish'
        ? { config: { provider: 'synthetic' }, reason: { kind: 'error', failure } }
        : { provider: 'synthetic', failure }),
    }, async () => undefined)
    assert.equal(result?.kind, preset === 'off' ? undefined : 'retry', preset)
    assert.equal(events.filter((event) => event.type === 'llm/retry').length, preset === 'off' ? 0 : 1, preset)
    if (eventName === 'agent/request-finish') {
      for (const kind of ['stop', 'tool-calls', 'max-tokens']) {
        const before = events.length
        let downstream = 0
        const success = await handler({ ...base, config: { provider: 'synthetic' }, reason: { kind } }, async () => { downstream += 1 })
        assert.equal(success, undefined, `${preset}/${kind} must not retry`)
        assert.equal(downstream, 1, `${preset}/${kind} must pass through`)
        assert.equal(events.length, before, `${preset}/${kind} must not append retry events`)
      }
    }
  } finally {
    for (const cleanup of dispose) await cleanup()
  }
}
for (const preset of ['off', 'normal', 'long', 'always']) await executeRetry(preset)
console.log('PASS actual official retry executor: INVALID_TOOL_ARGUMENTS retried under normal/long/always, off remains off')
const recoveredStream = new AssistantStreamAccumulator()
recoveredStream.push({ time: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } })
const stickyHistory = [
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } },
  { type: 'assistant/message', data: { turn: 2, step: 2, stream: recoveredStream.snapshot() } },
  { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } },
  { type: 'turn/end', data: { turn: 3, reason: { kind: 'error' } } },
]
assert.equal(plugin.countRecentFailures({ seq: stickyHistory.length, snapshotEvents: () => stickyHistory },
  (reason) => reason?.kind === 'error' || reason?.kind === 'max-tokens'), 1)
console.log('PASS installed durable stream representation: a final stop resets the sticky max-tokens history boundary')
console.log('PASS runtime contract complete: no user profile, real credentials or model calls were used; temporary listener disposed')
