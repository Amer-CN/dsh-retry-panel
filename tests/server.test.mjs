/**
 * dsh-auto-retry Host 侧单元测试。
 *
 * 直接跑：`node tests/server.test.mjs`，不启动 DSH、不读写任何真实 profile。
 * 测试自己伪造 ctx / settings：
 *   - fake settings 的 describe() 返回 `{ ns, revision, value }` 行；
 *   - fake ctx.inject(['settings'], cb) 同步创建并调用子级（settings 缺席时不回调），
 *     effect(fn) 立即执行，on(event, handler) 记录监听器。
 *
 * 覆盖：
 *   1. 导出契约（name / inject / Config / PRESETS）；
 *   2. 四档预设字段；
 *   3. buildOps 的路径与深拷贝；
 *   4. readPatience 的兜底与 volatile 引用读法；
 *   5. apply 注册 settings effect/监听，首次安装写入正确 ops；
 *   6. 已有 retryPolicy 时启动不写；
 *   7. 事件去重与换档后写入；
 *   8. settings 缺席 / describe 抛错 / mutate 拒绝时插件加载不失败。
 */
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'

import {
  Config,
  PRESETS,
  apply,
  applyToolGuard,
  buildContinueMessage,
  buildOps,
  clampInt,
  contentToText,
  continueDelayMs,
  countRecentFailures,
  decideTurnAction,
  extractToolResultId,
  fillContinueText,
  inject,
  isPermanentFailure,
  name,
  normalizePatience,
  parseFallbacks,
  readPatience,
  readSettings,
} from '../lib/index.js'

const LLM_NS = 'llm-pi-ai'
const failures = []
let passed = 0

/** 顺序执行一条用例；失败只记录，不中断后续用例。 */
async function test(label, run) {
  try {
    await run()
    passed += 1
    console.log(`ok ${passed} - ${label}`)
  } catch (error) {
    failures.push({ label, error })
    console.error(`not ok - ${label}`)
    console.error(error)
  }
}

/** 让 `void applyPatience(...)` 这类游离 promise 跑完。 */
const flush = () => new Promise((resolve) => setImmediate(resolve))

/**
 * 假 settings 服务。
 * @param {Array<object>} rows describe() 返回的行
 * @param {{ describeError?: Error, mutateError?: Error }} [options]
 */
function makeFakeSettings(rows, options = {}) {
  const calls = { describe: 0, mutate: [], configure: [] }

  /** 把成功的写入真正落进 rows，避免「写完还是缺」造成假循环。 */
  function applyOps(ns, ops) {
    if (!Array.isArray(rows) || options.applyOps === false) return
    const row = rows.find((entry) => entry && entry.ns === ns)
    if (!row || !row.value || typeof row.value !== 'object') return
    for (const op of ops) {
      if (op?.op !== 'set' || !Array.isArray(op.path) || op.path.length === 0) continue
      const [root, name, field] = op.path
      if (root === 'providers' && typeof name === 'string' && field === 'retryPolicy') {
        row.value.providers ??= {}
        row.value.providers[name] ??= {}
        row.value.providers[name].retryPolicy = op.value
      } else if (root === 'retryPolicy' && name === undefined) {
        row.value.retryPolicy = op.value
      }
    }
  }

  const settings = {
    describe() {
      calls.describe += 1
      if (options.describeError) throw options.describeError
      options.onDescribe?.(calls.describe)
      return typeof rows === 'function' ? rows(calls.describe) : rows
    },
    async mutate(ns, ops, expectedRevision) {
      calls.mutate.push({ ns, ops, expectedRevision })
      options.beforeMutate?.(ns, ops, expectedRevision)
      if (options.mutateError) throw options.mutateError
      applyOps(ns, ops)
    },
    configure(presentation, owner) {
      calls.configure.push({ presentation, owner })
      return () => {}
    },
  }
  return { settings, calls }
}

/**
 * 假 ctx。
 * @param {{ settings?: object, serviceAvailable?: boolean, getThrows?: Error }} [options]
 */
function makeFakeCtx(options = {}) {
  const { settings, serviceAvailable = true, getThrows, agents, services } = options
  const calls = {
    inject: [],
    effects: 0,
    disposers: [],
    listeners: new Map(),
    agentListeners: new Map(),
    agentDisposers: [],
    agentCallback: undefined,
    agentContext: undefined,
    warnings: [],
    infos: [],
  }
  const ctx = {
    fiber: { fake: true },
    logger: {
      info(message) {
        calls.infos.push(String(message))
      },
      warn(...args) {
        calls.warnings.push(args.map((arg) => String(arg)).join(' '))
      },
      error(...args) {
        calls.warnings.push(args.map((arg) => String(arg)).join(' '))
      },
    },
    get(serviceName) {
      if (getThrows) throw getThrows
      if (serviceName === 'settings') return serviceAvailable ? settings : undefined
      if (serviceName === 'agents') return agents
      if (services && Object.hasOwn(services, serviceName)) return services[serviceName]
      return undefined
    },
    inject(names, callback) {
      calls.inject.push(names)
      if (names.includes('settings')) {
        if (!serviceAvailable || !settings) return () => {}
        const settingsCtx = {
          settings,
          effect(run) {
            calls.effects += 1
            const cleanup = run()
            if (typeof cleanup === 'function') calls.disposers.push(cleanup)
            return cleanup
          },
          on(event, handler) {
            calls.listeners.set(event, handler)
            return () => {}
          },
        }
        callback(settingsCtx)
        return () => {}
      }
      if (names.includes('webServer') && names.includes('connection')) {
        if (!services || !services.webServer || !services.connection) return () => {}
        const serverCtx = {
          webServer: services.webServer,
          connection: services.connection,
          effect(run) {
            calls.effects += 1
            const cleanup = run()
            if (typeof cleanup === 'function') calls.disposers.push(cleanup)
            return cleanup
          },
        }
        callback(serverCtx)
        return () => {}
      }
      if (names.includes('agents')) {
        if (!agents) return () => {}
        const agentsCtx = {
          agents,
          effect(run) {
            calls.effects += 1
            const cleanup = run()
            if (typeof cleanup === 'function') calls.disposers.push(cleanup)
            if (typeof cleanup === 'function') calls.agentDisposers.push(cleanup)
            return cleanup
          },
          on(event, handler) {
            calls.agentListeners.set(event, handler)
            return () => {}
          },
        }
        calls.agentCallback = callback
        calls.agentContext = agentsCtx
        callback(agentsCtx)
        return () => {}
      }
      return () => {}
    },
  }
  return { ctx, calls }
}

/** 一行 `llm-pi-ai` describe 结果。 */
function llmRow(providers) {
  return [{ ns: LLM_NS, revision: 0, value: { providers } }]
}

await test('导出契约：name / inject / Config / PRESETS', () => {
  assert.equal(name, 'auto-retry')
  assert.ok(Array.isArray(inject), 'inject 必须是数组')
  assert.deepEqual(inject, [], 'inject 必须为空（不硬依赖 settings）')
  // schemastery 的 schema 是「可调用函数对象」，所以 function 也是合法形态。
  assert.ok(Config && (typeof Config === 'object' || typeof Config === 'function'), 'Config 必须是 schemastery schema')
  assert.equal(typeof Config.toJSON, 'function', 'Config 必须可被 loader 解析（有 toJSON）')
  // 解析后 patience 是 volatile 引用（有 get），readPatience 能正确读到默认值/显式值。
  assert.equal(readPatience(Config({})), 'normal', '默认档位必须是 normal')
  assert.equal(readPatience(Config({ patience: 'long' })), 'long', 'volatile 引用必须能读出面板值')
  assert.equal(typeof apply, 'function')
  assert.equal(typeof buildOps, 'function')
  assert.equal(typeof readPatience, 'function')
  assert.equal(typeof normalizePatience, 'function')
})

await test('PRESETS：四档齐全，字段与等待时长语义正确', () => {
  assert.deepEqual(Object.keys(PRESETS).sort(), ['always', 'long', 'normal', 'off'])
  for (const id of ['off', 'normal', 'long', 'always']) {
    const preset = PRESETS[id]
    assert.ok(preset && typeof preset === 'object', `${id} 必须是对象`)
    assert.ok(preset.mode === 'normal' || preset.mode === 'always', `${id}.mode 合法`)
    assert.ok(preset.backoff && typeof preset.backoff === 'object', `${id}.backoff 存在`)
    assert.equal(typeof preset.backoff.initialDelayMs, 'number')
    assert.equal(typeof preset.backoff.maxDelayMs, 'number')
    assert.equal(typeof preset.backoff.jitterRatio, 'number')
  }
  assert.equal(PRESETS.off.mode, 'normal')
  assert.equal(PRESETS.off.maxRetries, 0, 'off 必须 0 次重试')
  assert.equal(PRESETS.normal.maxRetries, 10)
  assert.equal(PRESETS.long.maxRetries, 40)
  assert.equal(PRESETS.always.mode, 'normal', '死磕档用极大 normal 预算，避免永久错误被 always 无限重试')
  assert.equal(PRESETS.always.maxRetries, 999, '死磕档必须有可读的有限预算')
  assert.ok(!PRESETS.always.retryableCodes.includes('QUOTA'), '死磕档不能无限重试真实额度耗尽')
  for (const id of ['off', 'normal', 'long', 'always']) {
    assert.ok(PRESETS[id].retryableCodes.includes('MALFORMED_RESPONSE'), `${id} 必须重试可恢复的畸形响应`)
    assert.ok(PRESETS[id].retryableCodes.includes('STREAM_CLOSED'), `${id} 必须重试流中断`)
    assert.ok(PRESETS[id].retryableCodes.includes('INVALID_TOOL_ARGUMENTS'), `${id} 必须重试请求失败且未执行工具的无效工具参数`)
  }
  for (const id of ['off', 'normal', 'long']) {
    assert.ok(PRESETS[id].retryableCodes.includes('QUOTA'), `${id} 必须重试 QUOTA（网关会把瞬时 429 误归类）`)
    assert.ok(PRESETS[id].retryableCodes.includes('PI_AI_ERROR'), `${id} 必须重试 PI_AI_ERROR`)
    assert.ok(PRESETS[id].retryableCodes.includes('RATE_LIMIT'))
    assert.ok(PRESETS[id].retryableCodes.includes('UNKNOWN'))
  }
})

await test('buildOps：每个 provider 一条 set，路径正确且值为深拷贝', () => {
  const providers = { mock: {}, other: {} }
  const ops = buildOps(providers, 'long')
  assert.equal(ops.length, 2)
  assert.deepEqual(
    ops.map((op) => op.path),
    [
      ['providers', 'mock', 'retryPolicy'],
      ['providers', 'other', 'retryPolicy'],
    ],
  )
  for (const op of ops) {
    assert.equal(op.op, 'set')
    assert.deepEqual(op.value, PRESETS.long)
  }

  // 深拷贝：改一条 op 的值不能污染 PRESETS，也不能串到另一条 op。
  assert.notEqual(ops[0].value, PRESETS.long)
  assert.notEqual(ops[0].value, ops[1].value)
  assert.notEqual(ops[0].value.backoff, ops[1].value.backoff)
  ops[0].value.backoff.initialDelayMs = 999999
  ops[0].value.maxRetries = -1
  assert.equal(PRESETS.long.backoff.initialDelayMs, 1000, 'PRESETS 不能被测试改动影响')
  assert.equal(PRESETS.long.maxRetries, 40)
  assert.equal(ops[1].value.backoff.initialDelayMs, 1000)
})

await test('buildOps：非法档位回 normal，空/异常 providers 返回空数组', () => {
  const ops = buildOps({ only: {} }, 'bogus')
  assert.equal(ops.length, 1)
  assert.deepEqual(ops[0].value, PRESETS.normal)
  assert.deepEqual(buildOps({}, 'normal'), [])
  assert.deepEqual(buildOps(null, 'normal'), [])
  assert.deepEqual(buildOps(undefined, 'normal'), [])
  assert.deepEqual(buildOps([], 'normal'), [])
})

await test('readPatience：普通值、volatile 引用、非法值与缺省兜底', () => {
  assert.equal(readPatience(undefined), 'normal')
  assert.equal(readPatience(null), 'normal')
  assert.equal(readPatience({}), 'normal')
  assert.equal(readPatience({ patience: 'always' }), 'always')
  assert.equal(readPatience({ patience: 'bogus' }), 'normal')
  assert.equal(
    readPatience({
      patience: {
        get() {
          return 'long'
        },
      },
    }),
    'long',
    'config.patience 是 { get() } 时必须能读',
  )
  assert.equal(
    readPatience({
      patience: {
        get() {
          return 'NOPE'
        },
      },
    }),
    'normal',
  )
  assert.equal(
    readPatience({
      patience: {
        get() {
          throw new Error('boom')
        },
      },
    }),
    'normal',
    '读取抛错也要兜底',
  )
  assert.equal(normalizePatience('off'), 'off')
  assert.equal(normalizePatience(undefined), 'normal')
})

await test('apply：注册 settings effect/监听，首次安装写入全部 provider', async () => {
  const { settings, calls: settingsCalls } = makeFakeSettings(llmRow({ mock: {}, other: {} }))
  const { ctx, calls } = makeFakeCtx({ settings })

  await apply(ctx, { patience: 'long' })

  // 1) 注册了可选 settings 子级，并在子级里注册了两条 effect。
  assert.equal(calls.inject.length, 3)
  assert.deepEqual(calls.inject[0], ['settings'])
  assert.deepEqual(calls.inject[1], ['webServer', 'connection'])
  assert.deepEqual(calls.inject[2], ['agents'])
  assert.equal(calls.effects, 2, '应有 configure + document-updated 两条 effect')
  assert.ok(calls.listeners.has('settings/document-updated'), '必须监听 document-updated')

  // 2) configure({ auto: false }, ctx.fiber)
  assert.equal(settingsCalls.configure.length, 1)
  assert.deepEqual(settingsCalls.configure[0].presentation, { auto: false })
  assert.equal(settingsCalls.configure[0].owner, ctx.fiber)

  // 3) 首次安装：所有 provider 都没有 retryPolicy → 写两处，路径精确。
  assert.equal(settingsCalls.mutate.length, 1)
  const [{ ns, ops }] = settingsCalls.mutate
  assert.equal(ns, LLM_NS)
  assert.equal(ops.length, 2)
  assert.deepEqual(
    ops.map((op) => op.path),
    [
      ['providers', 'mock', 'retryPolicy'],
      ['providers', 'other', 'retryPolicy'],
    ],
  )
  for (const op of ops) {
    assert.equal(op.op, 'set')
    assert.deepEqual(op.value, PRESETS.long)
  }
  assert.ok(calls.infos.some((line) => line.includes('patience="long"')), '成功后有 info 日志')
})

await test('apply：只给缺 retryPolicy 的 provider 补策略，不覆盖手工配置', async () => {
  const custom = { mode: 'normal', maxRetries: 2, backoff: { initialDelayMs: 500, maxDelayMs: 5000, jitterRatio: 0 } }
  const rows = llmRow({ mock: {}, other: { retryPolicy: custom } })
  const { settings, calls: settingsCalls } = makeFakeSettings(rows)
  const { ctx } = makeFakeCtx({ settings })

  await apply(ctx, { patience: 'always' })

  assert.equal(settingsCalls.mutate.length, 1, '只补缺策略的 provider')
  assert.deepEqual(
    settingsCalls.mutate[0].ops.map((op) => op.path),
    [['providers', 'mock', 'retryPolicy']],
    '已配置的 other 不能被动',
  )
  assert.deepEqual(settingsCalls.mutate[0].ops[0].value, PRESETS.always)
})

await test('apply：读取配置失败时不部分写入，下一次保存可重新应用', async () => {
  const rows = [
    ...llmRow({ mock: { retryPolicy: structuredClone(PRESETS.normal) } }),
    { ns: 'llm-deepseek', revision: 4, value: { retryPolicy: structuredClone(PRESETS.normal) } },
  ]
  let failNextDescribe = false
  const { settings, calls: settingsCalls } = makeFakeSettings(rows, {
    onDescribe() {
      if (!failNextDescribe) return
      failNextDescribe = false
      throw new Error('synthetic settings describe failure')
    },
  })
  const routes = []
  const services = {
    webServer: { register(spec) { routes.push(spec); return () => {} } },
    connection: { requestRejection: () => undefined },
  }
  const { ctx } = makeFakeCtx({ settings, services })
  await apply(ctx, { patience: 'off' })
  const path = '/api/auto-retry/apply'
  const route = routes.find((entry) => entry.path === path)
  assert.ok(route, 'provider apply route should be registered')

  failNextDescribe = true
  const failed = await callRoute(route, path, 'POST')
  assert.equal(failed.status, 500, 'read failure must remain retryable in the client')
  assert.equal(failed.body.ok, false)
  assert.equal(settingsCalls.mutate.length, 0, 'do not write either namespace from an incomplete snapshot')
  assert.deepEqual(rows[0].value.providers.mock.retryPolicy, PRESETS.normal)
  assert.deepEqual(rows[1].value.retryPolicy, PRESETS.normal)

  const retried = await callRoute(route, path, 'POST')
  assert.equal(retried.status, 200)
  assert.equal(retried.body.ok, true)
  assert.equal(rows[0].value.providers.mock.retryPolicy.maxRetries, 0)
  assert.equal(rows[1].value.retryPolicy.maxRetries, 0)
})

await test('apply：一个 namespace 成功、另一个 revision 冲突时仍报告失败', async () => {
  const manual = { mode: 'normal', maxRetries: 7, retryableCodes: ['SERVER'], backoff: { initialDelayMs: 700, maxDelayMs: 7000, jitterRatio: 0 } }
  const rows = [
    ...llmRow({ mock: { retryPolicy: structuredClone(PRESETS.normal) } }),
    { ns: 'llm-deepseek', revision: 4, value: { retryPolicy: structuredClone(PRESETS.normal) } },
  ]
  const { settings, calls: settingsCalls } = makeFakeSettings(rows, {
    beforeMutate(ns, _ops, expectedRevision) {
      if (ns !== LLM_NS) return
      assert.equal(expectedRevision, 0)
      rows[0].value.providers.mock.retryPolicy = manual
      rows[0].revision = 1
      throw new Error('settings namespace "llm-pi-ai" changed since it was read (expected revision 0, now 1)')
    },
  })
  const routes = []
  const services = {
    webServer: { register(spec) { routes.push(spec); return () => {} } },
    connection: { requestRejection: () => undefined },
  }
  const { ctx } = makeFakeCtx({ settings, services })
  await apply(ctx, { patience: 'off' })
  const route = routes.find((entry) => entry.path === '/api/auto-retry/apply')
  assert.ok(route, 'provider apply route should be registered')

  const res = {
    statusCode: 0,
    body: '',
    setHeader() {},
    end(body) { this.body = body ?? '' },
  }
  await route.handler({ method: 'POST' }, res, { principal: { kind: 'owner' } })

  assert.equal(res.statusCode, 500, 'partial application must remain retryable in the client')
  assert.equal(JSON.parse(res.body).ok, false)
  assert.deepEqual(rows[0].value.providers.mock.retryPolicy, manual, 'CAS must preserve concurrent user policy')
  assert.deepEqual(rows[1].value.retryPolicy, PRESETS.off, 'the other namespace may have committed')
  assert.equal(settingsCalls.mutate.length, 2)
})

await test('apply：并发手工策略更新时 CAS 不覆盖用户值并重新检查剩余缺项', async () => {
  const manual = { mode: 'normal', maxRetries: 7, retryableCodes: ['SERVER'], backoff: { initialDelayMs: 700, maxDelayMs: 7000, jitterRatio: 0 } }
  const rows = llmRow({ mock: {}, added: {}, other: { retryPolicy: structuredClone(PRESETS.normal) } })
  let calls
  let conflictInjected = false
  let observedRevision
  const { settings, calls: settingsCalls } = makeFakeSettings(rows, {
    beforeMutate(ns, ops, expectedRevision) {
      if (ns !== LLM_NS || conflictInjected) return
      conflictInjected = true
      observedRevision = expectedRevision
      assert.deepEqual(
        ops.map((op) => op.path),
        [['providers', 'mock', 'retryPolicy'], ['providers', 'added', 'retryPolicy']],
      )
      rows[0].value.providers.mock.retryPolicy = manual
      rows[0].revision = 1
      calls.listeners.get('settings/document-updated')?.('llm-pi-ai')
      // A real SettingsForms editor sees this revision mismatch and refuses the stale SET.
      if (expectedRevision === 0) {
        throw new Error('settings namespace "llm-pi-ai" changed since it was read (expected revision 0, now 1)')
      }
      // Legacy path with no expected revision proceeds and overwrites the concurrent manual choice.
    },
  })
  const { ctx, calls: ctxCalls } = makeFakeCtx({ settings })
  calls = ctxCalls

  await apply(ctx, { patience: 'long' })
  assert.equal(observedRevision, 0, '补缺 mutate 必须带刚读取的 settings revision')
  await new Promise((resolve) => setTimeout(resolve, 150))

  assert.deepEqual(rows[0].value.providers.mock.retryPolicy, manual, '过期自动快照不能覆盖用户手改值')
  assert.deepEqual(rows[0].value.providers.added.retryPolicy, PRESETS.long, '冲突后应重查并补剩余缺项')
  assert.deepEqual(rows[0].value.providers.other.retryPolicy, PRESETS.normal)
  assert.equal(settingsCalls.mutate.length, 2, '一次 CAS 冲突后重查，最终只补剩余 provider')
  assert.ok(calls.warnings.some((message) => message.includes('settings namespace')))
})

await test('apply：HMR 事务内启动与 provider 更新都在事务外补缺', async () => {
  const transaction = new AsyncLocalStorage()
  const hmr = {
    executing: transaction,
    async runExclusive(operation) {
      if (transaction.getStore() === true) throw new Error('HMR transactions cannot be nested')
      return transaction.run(true, operation)
    },
  }
  const providers = { mock: {} }
  const beforeMutate = (ns, ops) => {
    if (transaction.getStore() === true) throw new Error('HMR transactions cannot be nested')
    if (ns !== LLM_NS) return
    for (const op of ops) {
      const [, providerName, field] = op.path
      if (field === 'retryPolicy') providers[providerName].retryPolicy = structuredClone(op.value)
    }
  }
  const { settings, calls: settingsCalls } = makeFakeSettings(
    () => llmRow(providers),
    { beforeMutate },
  )
  const { ctx, calls } = makeFakeCtx({ settings, services: { hmr } })

  // Cordis/HMR 重载中 apply 本身也运行在 exclusive 的 AsyncLocalStorage scope 内。
  await hmr.runExclusive(() => apply(ctx, { patience: 'long' }))
  assert.equal(providers.mock.retryPolicy, undefined, 'HMR 事务尚未结束时不能写')
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.deepEqual(providers.mock.retryPolicy, PRESETS.long, '启动时缺失策略在事务完成后补上')

  providers.added = {}
  const listener = calls.listeners.get('settings/document-updated')
  await hmr.runExclusive(async () => {
    listener('llm-pi-ai')
    assert.equal(providers.added.retryPolicy, undefined, '事件事务内不能同步写')
  })
  await new Promise((resolve) => setTimeout(resolve, 100))

  assert.deepEqual(providers.added.retryPolicy, PRESETS.long, '新 provider 在事务完成后补上策略')
  assert.equal(settingsCalls.mutate.length, 2, '启动和新增各补一次')
  assert.ok(calls.warnings.every((line) => !line.includes('HMR transactions cannot be nested')))
})

await test('apply：HMR 事务内新增 provider 事件在事务外补缺', async () => {
  const transaction = new AsyncLocalStorage()
  const hmr = {
    executing: transaction,
    async runExclusive(operation) {
      if (transaction.getStore() === true) throw new Error('HMR transactions cannot be nested')
      return transaction.run(true, operation)
    },
  }
  const providers = { mock: { retryPolicy: structuredClone(PRESETS.normal) } }
  const beforeMutate = (ns, ops) => {
    if (transaction.getStore() === true) throw new Error('HMR transactions cannot be nested')
    if (ns !== LLM_NS) return
    for (const op of ops) {
      const [, providerName, field] = op.path
      if (field === 'retryPolicy') providers[providerName].retryPolicy = structuredClone(op.value)
    }
  }
  const { settings, calls: settingsCalls } = makeFakeSettings(
    () => llmRow(providers),
    { beforeMutate },
  )
  const { ctx, calls } = makeFakeCtx({ settings, services: { hmr } })
  await apply(ctx, { patience: 'long' })
  assert.equal(settingsCalls.mutate.length, 0, '已有策略的 provider 不应被动')

  providers.added = {}
  const listener = calls.listeners.get('settings/document-updated')
  await hmr.runExclusive(async () => {
    listener('llm-pi-ai')
    assert.equal(providers.added.retryPolicy, undefined, '事务内不能同步 mutate')
  })
  await new Promise((resolve) => setTimeout(resolve, 100))

  assert.deepEqual(providers.added.retryPolicy, PRESETS.long, '脱离 HMR transaction 后应补上策略')
  assert.ok(!calls.warnings.some((line) => line.includes('HMR transactions cannot be nested')))
  assert.equal(settingsCalls.mutate.length, 1)
})

await test('apply：document-updated 不在事件里写，延后检查也不重复写', async () => {
  const { settings, calls: settingsCalls } = makeFakeSettings(llmRow({ mock: {}, other: {} }))
  const { ctx, calls } = makeFakeCtx({ settings })

  await apply(ctx, { patience: 'normal' })
  assert.equal(settingsCalls.mutate.length, 1, '首次安装写一次 normal')

  const listener = calls.listeners.get('settings/document-updated')
  assert.equal(typeof listener, 'function')

  // 事件发生在 settings 的 HMR 事务里，直接 mutate 会撞
  // "HMR transactions cannot be nested"；所以事件里只能排延后检查。
  listener('auto-retry')
  assert.equal(settingsCalls.mutate.length, 1, '事件里不允许同步写')

  // 延后检查在事务外跑；策略已齐，不应再写。
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(settingsCalls.mutate.length, 1, '没有缺失时延后检查也不写')
})

await test('apply：describe 同步广播 document-updated 时不重复首装写入', async () => {
  // rc.5 的 settings.describe() 会同步 emit settings/document-updated；
  // 监听器会回头再调 maybeFirstInstall()。没有重入保护时会递归/重复写。
  let notify
  const { settings, calls: settingsCalls } = makeFakeSettings(llmRow({ mock: {} }), {
    onDescribe: () => notify?.(),
  })
  const { ctx, calls } = makeFakeCtx({ settings })
  notify = () => calls.listeners.get('settings/document-updated')?.('llm-pi-ai')

  await apply(ctx, { patience: 'normal' })
  await flush()

  assert.equal(settingsCalls.mutate.length, 1, '重入不能重复写 retryPolicy')
  assert.ok(settingsCalls.describe <= 6, `describe 次数应有界，实际 ${settingsCalls.describe}`)
})

await test('apply：settings 缺席时静默跳过，不抛错', async () => {
  const { ctx, calls } = makeFakeCtx({ serviceAvailable: false })
  await apply(ctx, { patience: 'long' })
  assert.deepEqual(calls.inject, [['settings'], ['webServer', 'connection'], ['agents']], '仍尝试注册可选子级')
  assert.equal(calls.effects, 0, 'settings 缺席时子级不运行')
  assert.equal(calls.warnings.length, 0, '缺席是正常情况，不需要警告')
})

await test('apply：ctx.get 抛错时只 warn，不阻断加载', async () => {
  const { ctx, calls } = makeFakeCtx({ getThrows: new Error('no service registry') })
  await apply(ctx, { patience: 'normal' })
  assert.ok(calls.warnings.some((line) => line.includes('settings')), '要有 warn')
})

await test('apply：settings.describe() 抛错时只 warn，不阻断加载', async () => {
  const rows = llmRow({ mock: {} })
  const { settings } = makeFakeSettings(rows, { describeError: new Error('configEditor unavailable') })
  const { ctx, calls } = makeFakeCtx({ settings })
  await apply(ctx, { patience: 'long' })
  assert.ok(calls.warnings.some((line) => line.includes('describe() failed')), '要警告 describe 失败')
})

await test('apply：settings.mutate() 拒绝时只 warn，不阻断加载', async () => {
  const { settings, calls: settingsCalls } = makeFakeSettings(llmRow({ mock: {} }), {
    mutateError: new Error('field is not volatile'),
  })
  const { ctx, calls } = makeFakeCtx({ settings })
  await apply(ctx, { patience: 'off' })
  assert.equal(settingsCalls.mutate.length, 1)
  assert.ok(calls.warnings.some((line) => line.includes('failed to write')), '要警告写入失败')
})

await test('apply：providers 为空或缺失时不写入', async () => {
  for (const rows of [llmRow({}), [], [{ ns: LLM_NS, revision: 0, value: {} }]]) {
    const { settings, calls: settingsCalls } = makeFakeSettings(rows)
    const { ctx } = makeFakeCtx({ settings })
    await apply(ctx, { patience: 'normal' })
    assert.equal(settingsCalls.mutate.length, 0)
  }
})

await test('apply：config 缺省按 normal 处理', async () => {
  const { settings, calls: settingsCalls } = makeFakeSettings(llmRow({ mock: {} }))
  const { ctx } = makeFakeCtx({ settings })
  await apply(ctx, undefined)
  assert.equal(settingsCalls.mutate.length, 1)
  assert.deepEqual(settingsCalls.mutate[0].ops[0].value, PRESETS.normal)
})

await test('readSettings：默认值、volatile 解包与 clamp', () => {
  const defaults = readSettings(undefined)
  assert.equal(defaults.patience, 'normal')
  assert.equal(defaults.autoContinue, true)
  assert.equal(defaults.continueDelaySec, 5)
  assert.equal(defaults.maxConsecutive, 5)
  assert.equal(defaults.continueText, '继续')
  assert.equal(defaults.continueOnMaxTokens, true)
  assert.equal(defaults.idleWatchdog, false)
  assert.equal(defaults.idleTimeoutSec, 180)

  const custom = readSettings({
    patience: { get: () => 'always' },
    autoContinue: { get: () => false },
    continueDelaySec: { get: () => 9999 },
    maxConsecutive: { get: () => 0 },
    continueText: { get: () => '  再试试  ' },
    continueOnMaxTokens: { get: () => false },
    idleWatchdog: { get: () => true },
    idleTimeoutSec: { get: () => 1 },
  })
  assert.equal(custom.patience, 'always')
  assert.equal(custom.autoContinue, false)
  assert.equal(custom.continueDelaySec, 600, '上限 600 秒')
  assert.equal(custom.maxConsecutive, 1, '下限 1 次')
  assert.equal(custom.continueText, '再试试')
  assert.equal(custom.continueOnMaxTokens, false)
  assert.equal(custom.idleWatchdog, true)
  assert.equal(custom.idleTimeoutSec, 30, '下限 30 秒')

  assert.equal(clampInt('abc', 0, 10, 3), 3)
  assert.equal(clampInt(12.6, 0, 10, 3), 10)
  assert.equal(clampInt(-5, 0, 10, 3), 0)
})

await test('decideTurnAction：成功重置 / 失败继续 / 用户停止不继续 / 截断与看门狗', () => {
  const base = { autoContinue: true, continueOnMaxTokens: true, idleWatchdog: false }
  assert.equal(decideTurnAction({ kind: 'completed' }, base), 'reset')
  assert.equal(decideTurnAction({ kind: 'error', error: { code: 'RATE_LIMIT' } }, base), 'continue')
  assert.equal(decideTurnAction({ kind: 'error' }, { ...base, autoContinue: false }), 'none')
  assert.equal(decideTurnAction({ kind: 'error', error: { code: 'AUTH' } }, base), 'skip')
  assert.equal(decideTurnAction({ kind: 'error', error: { code: 'QUOTA' } }, base), 'skip')
  assert.equal(decideTurnAction({ kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED' } }, base), 'skip')
  assert.equal(decideTurnAction({ kind: 'error', error: { code: 'INVALID_REQUEST' } }, base), 'skip')
  assert.equal(decideTurnAction({ kind: 'error', error: { code: 'CONTENT_REFUSED' } }, base), 'skip')
  assert.equal(decideTurnAction({ kind: 'error', error: { code: 'SERVER' } }, base), 'continue')
  assert.equal(decideTurnAction({ kind: 'max-tokens' }, base), 'continue')
  assert.equal(decideTurnAction({ kind: 'max-tokens' }, { ...base, continueOnMaxTokens: false }), 'none')
  assert.equal(decideTurnAction({ kind: 'aborted', reason: { kind: 'user' } }, base), 'none')
  assert.equal(decideTurnAction({ kind: 'aborted', reason: { kind: 'hook', reason: 'auto-retry: idle watchdog' } }, { ...base, idleWatchdog: true }), 'continue')
  assert.equal(decideTurnAction({ kind: 'aborted', reason: { kind: 'hook' } }, { ...base, idleWatchdog: false }), 'none')
  assert.equal(decideTurnAction({ kind: 'interrupted' }, base), 'none')
})

await test('decideTurnAction：账号登出和其他 hook 不得被当作自身看门狗', () => {
  const settings = { autoContinue: true, continueOnMaxTokens: true, idleWatchdog: true }
  for (const reason of [undefined, 'deepseek-account/signed-out', 'other-plugin', 'auto-retry: idle watchdog extra']) {
    assert.equal(decideTurnAction({ kind: 'aborted', reason: { kind: 'hook', reason } }, settings), 'none')
  }
  assert.equal(decideTurnAction({ kind: 'aborted', reason: { kind: 'hook', reason: 'auto-retry: idle watchdog' } }, { ...settings, autoContinue: false }), 'none')
})

await test('isPermanentFailure：认证/额度/上下文/模型不存在为永久，网络类为临时', () => {
  const permanentCodes = [
    'ABORTED',
    'ACCOUNT_QUOTA',
    'ACCOUNT_SIGN_IN_REQUIRED',
    'ACCOUNT_TOKEN_INVALID',
    'AUTH',
    'CLIENT_UPGRADE_REQUIRED',
    'CONTENT_REFUSED',
    'CONTEXT_WINDOW_EXCEEDED',
    'DISCOVERY_FAILED',
    'DISCOVERY_UNSUPPORTED',
    'DUPLICATE_ADAPTER',
    'DUPLICATE_DIRECTORY',
    'DUPLICATE_DISCOVERY',
    'FILES_API',
    'IMAGE_OFFLOAD_REQUIRED',
    'INVALID_ADAPTER',
    'INVALID_CATALOG',
    'INVALID_CONFIG',
    'INVALID_CREDENTIAL',
    'INVALID_DIRECTORY',
    'INVALID_DISCOVERY',
    'INVALID_MODEL_CONTEXT',
    'INVALID_MODEL_INFO',
    'INVALID_MODEL_MAX_TOKENS',
    'INVALID_MODEL_REASONING',
    'INVALID_PREPARED_CALL',
    'INVALID_REPLAY_STATE',
    'INVALID_REQUEST',
    'INVALID_RESPONSE',
    'MISSING_CREDENTIAL',
    'MODEL_SWITCH_COMPACTION_FAILED',
    'MODEL_UNSUPPORTED',
    'NO_ADAPTER',
    'NO_CREDENTIAL_STORE',
    'NO_DISCOVERY',
    'QUOTA',
    'REGISTRATION_DISPOSED',
    'REQUEST_EXTENSION',
    'REQUEST_HEADERS',
    'UNKNOWN_MODEL',
    'UNSTORABLE_PROVIDER_ID',
    'UNSUPPORTED_CONTENT',
    'UNSUPPORTED_OPTION',
    'UNSUPPORTED_REASONING_EFFORT',
  ]
  for (const code of permanentCodes) {
    assert.equal(isPermanentFailure({ code }), true, `${code} 必须停止自动继续`)
  }
  assert.equal(isPermanentFailure({ code: 'X', message: 'invalid api key' }), true)
  assert.equal(isPermanentFailure({ code: 'X', message: 'maximum context length exceeded' }), true)
  assert.equal(isPermanentFailure({ code: 'RATE_LIMIT', message: '429 capacity' }), false)
  assert.equal(isPermanentFailure({ code: 'SERVER', message: '502 bad gateway' }), false)
  assert.equal(isPermanentFailure({ code: 'STREAM_CLOSED', message: 'upstream stream ended' }), false)
  assert.equal(isPermanentFailure({ code: 'MALFORMED_RESPONSE', message: 'bad json' }), false)
  assert.equal(isPermanentFailure({ code: 'X', message: 'socket hang up' }), false)
})

await test('continueDelayMs：连续失败按 2 倍增长，封顶 10 分钟', () => {
  const settings = { continueDelaySec: 5 }
  assert.equal(continueDelayMs(settings, 0), 5000)
  assert.equal(continueDelayMs(settings, 1), 10000)
  assert.equal(continueDelayMs(settings, 3), 40000)
  assert.equal(continueDelayMs(settings, 20), 600000)
  assert.equal(continueDelayMs({ continueDelaySec: 0 }, 5), 0)
})

await test('fillContinueText / applyToolGuard：模板占位符与幂等护栏', () => {
  assert.equal(fillContinueText('继续', { code: '429' }), '继续')
  assert.equal(fillContinueText('继续（{code}，第 {attempt} 次）', { code: '429', attempt: 2 }), '继续（429，第 2 次）')
  assert.equal(fillContinueText('', { code: '429' }), '继续')
  const guarded = applyToolGuard('继续', { name: 'git_push', result: false })
  assert.ok(guarded.includes('git_push'))
  assert.ok(guarded.includes('可能没有完成'))
  assert.equal(applyToolGuard('继续', { name: 'git_push', result: true }), '继续')
  assert.equal(applyToolGuard('继续', undefined), '继续')
})

await test('extractToolResultId：兼容 message 层与 content 分片的 callId', () => {
  // 0.2.1-rc.5 的 createToolResultMessage：toolCallId 在 message 层。
  assert.equal(extractToolResultId({ message: { toolCallId: 'call-1', content: [] } }), 'call-1')
  // source 上也带一份。
  assert.equal(extractToolResultId({ message: { source: { kind: 'tool', callId: 'call-2' } } }), 'call-2')
  // 老消息形态：tool-result content 分片。
  assert.equal(
    extractToolResultId({ message: { content: [{ type: 'tool-result', toolCallId: 'call-3' }] } }),
    'call-3',
  )
  // 更早的直传形态。
  assert.equal(extractToolResultId({ callId: 'call-4' }), 'call-4')
  // 优先级：content 分片 > message 层 > source > data。
  assert.equal(
    extractToolResultId({
      callId: 'call-4',
      message: {
        toolCallId: 'call-1',
        source: { callId: 'call-2' },
        content: [{ type: 'tool-result', toolCallId: 'call-3' }],
      },
    }),
    'call-3',
  )
  // 都没有时返回 undefined（调用方按「无法关联」保守处理）。
  assert.equal(extractToolResultId({ message: { content: [{ type: 'text', text: 'ok' }] } }), undefined)
  assert.equal(extractToolResultId({ message: { toolCallId: '' } }), undefined)
  assert.equal(extractToolResultId(undefined), undefined)
})

await test('buildContinueMessage：user 角色 + text part + auto-retry source', () => {
  const message = buildContinueMessage('继续')
  assert.equal(message.role, 'user')
  assert.equal(message.content[0].type, 'text')
  assert.equal(message.content[0].text, '继续')
  assert.equal(message.source.kind, 'auto-retry')
  assert.ok(typeof message.id === 'string' && message.id.length > 0)
  assert.equal(contentToText([{ type: 'text', text: '继' }, { type: 'text', text: '续' }]), '继续')
  assert.equal(contentToText('继续'), '继续')
  assert.equal(contentToText(undefined), '')
})

/** 假 agent：只实现自动继续用到的字段。 */
function makeFakeAgent(id = 'session-1', events = []) {
  return {
    id,
    status: 'idle',
    session: {
      header: { origin: 'main' },
      seq: events.length,
      snapshotEvents(from = 0, to = events.length) {
        return events.slice(from, to)
      },
      eventAt(index) {
        return events[index]
      },
    },
    followups: [],
    cancels: [],
    steers: [],
    followup(message) {
      this.followups.push(message)
    },
    steer(message) {
      this.steers.push(message)
      return true
    },
    cancel(cause, options) {
      this.cancels.push({ cause, options })
    },
  }
}

function makeFakeAgents(agent) {
  return {
    get(id) {
      return id === agent.id ? agent : undefined
    },
    list() {
      return [agent]
    },
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function setupAutoContinue(overrides = {}, agent = makeFakeAgent(), services = {}) {
  const agents = makeFakeAgents(agent)
  const { settings } = makeFakeSettings(llmRow({ mock: { retryPolicy: { mode: 'normal', maxRetries: 0 } } }))
  const { ctx, calls } = makeFakeCtx({ settings, agents, services })
  const config = {
    patience: 'normal',
    autoContinue: true,
    continueDelaySec: 0,
    maxConsecutive: 2,
    continueText: '继续',
    continueOnMaxTokens: true,
    idleWatchdog: false,
    idleTimeoutSec: 180,
    ...overrides,
  }
  await apply(ctx, config)
  const emit = calls.agentListeners.get('session/event')
  assert.equal(typeof emit, 'function', '要注册 session/event')
  return { agent, agents, ctx, calls, emit }
}

await test('auto-continue：error 回合后发送「继续」，达到 maxConsecutive 停止', async () => {
  const { agent, emit } = await setupAutoContinue({ maxConsecutive: 2 })
  const errorTurn = { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } } }

  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.equal(agent.followups.length, 1)
  assert.equal(agent.followups[0].content[0].text, '继续')

  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.equal(agent.followups.length, 2)

  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.equal(agent.followups.length, 2, '超过上限后不再自动继续')
})

await test('auto-continue：截断回合按开关继续；用户手动停止后不再继续，成功回合重置', async () => {
  const { agent, emit } = await setupAutoContinue()
  const maxTokens = { type: 'turn/end', data: { reason: { kind: 'max-tokens' } } }
  emit({ id: agent.id }, maxTokens)
  await sleep(20)
  assert.equal(agent.followups.length, 1, '截断也要继续')

  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } } })
  await sleep(20)
  assert.equal(agent.followups.length, 1, '用户手动停止后不自动继续')

  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } } })
  await sleep(20)
  assert.equal(agent.followups.length, 2, '成功回合后恢复自动继续')
})

await test('auto-continue：账号登出不发送继续，自身 watchdog 仍可恢复', async () => {
  const { agent, emit } = await setupAutoContinue({ idleWatchdog: true })
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'deepseek-account/signed-out' } } } })
  await sleep(20)
  assert.equal(agent.followups.length, 0, '账号登出必须保持停止')
  // 外部取消会锁住当前失败段；成功的新任务才恢复自动继续。
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'auto-retry: idle watchdog' } } } })
  await sleep(20)
  assert.equal(agent.followups.length, 1, '自身超时仍应发一次继续')
})

await test('auto-continue：人工消息取消待发；自身「继续」回显不取消', async () => {
  const { agent, emit } = await setupAutoContinue({ continueDelaySec: 1 })
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } })
  // 模拟用户在这 200ms 内插话
  emit(
    { id: agent.id },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '先别动' }] } },
  )
  await sleep(300)
  assert.equal(agent.followups.length, 0, '人工消息后取消待发')
})

await test('auto-continue：auto-retry 来源消息不取消待发', async () => {
  const { agent, emit } = await setupAutoContinue({ continueDelaySec: 0 })
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } })
  emit(
    { id: agent.id },
    { type: 'user/message', data: { source: { kind: 'auto-retry' }, content: [{ type: 'text', text: '继续' }] } },
  )
  await sleep(20)
  assert.equal(agent.followups.length, 1, '插件自己的消息不能触发人工接管')
})

await test('auto-continue：AUTH 等永久失败不自动继续', async () => {
  const { agent, emit } = await setupAutoContinue()
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'AUTH' } } } })
  await sleep(20)
  assert.equal(agent.followups.length, 0, '认证失败重试无意义，必须人工处理')
})

await test('auto-continue：最后工具无结果时附加幂等护栏；有结果则不附加', async () => {
  const { agent, emit } = await setupAutoContinue()

  emit({ id: agent.id }, { type: 'tool/call', data: { name: 'git_push', callId: 'c1' } })
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } })
  await sleep(20)
  const guarded = agent.followups[0].content[0].text
  assert.ok(guarded.includes('git_push'), '护栏要点名工具')
  assert.ok(guarded.includes('可能没有完成'), '没结果时要提醒先核验')

  emit({ id: agent.id }, { type: 'turn/start' })
  emit({ id: agent.id }, { type: 'tool/call', data: { name: 'read_file', callId: 'c2' } })
  emit(
    { id: agent.id },
    { type: 'tool/result', data: { message: { content: [{ type: 'tool-result', toolCallId: 'c2' }] } } },
  )
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } })
  await sleep(20)
  assert.equal(agent.followups[1].content[0].text, '继续', '有结果时不附加护栏')
})

await test('压缩吞轮：检查点后零产出 completed 自动补续写；有 assistant 输出不补', async () => {
  const { agent, emit } = await setupAutoContinue()

  emit({ id: agent.id }, { type: 'turn/start' })
  emit(
    { id: agent.id },
    { type: 'user/message', data: { source: { kind: 'compact-checkpoint' }, content: [] } },
  )
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await sleep(20)
  assert.equal(agent.followups.length, 1, '压缩检查点吞轮要补续写')
  assert.ok(agent.followups[0].content[0].text.includes('检查点'))

  emit({ id: agent.id }, { type: 'turn/start' })
  emit(
    { id: agent.id },
    { type: 'user/message', data: { source: { kind: 'compact-checkpoint' }, content: [] } },
  )
  emit({ id: agent.id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ok' }] } } })
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await sleep(20)
  assert.equal(agent.followups.length, 1, '有正常输出就不是压缩吞轮')
})

await test('in-turn：max-tokens 时同轮 steer 续写，单轮上限 3 次', async () => {
  const { agent, calls } = await setupAutoContinue()
  const stream = calls.agentListeners.get('agent/assistant-stream')
  const stopping = calls.agentListeners.get('agent/turn-stopping')
  assert.equal(typeof stream, 'function')
  assert.equal(typeof stopping, 'function')

  for (let i = 1; i <= 3; i += 1) {
    stream({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })
    stopping({ agent, turn: 7, signal: { aborted: false } })
    assert.equal(agent.steers.length, i, `第 ${i} 次同轮续写`)
  }
  stream({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })
  stopping({ agent, turn: 7, signal: { aborted: false } })
  assert.equal(agent.steers.length, 3, '达到单轮上限后放行 turn/end')
  assert.ok(agent.steers[0].content[0].text.includes('截断'))

  // 非 max-tokens 的 finish 不触发
  stream({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } } })
  stopping({ agent, turn: 8, signal: { aborted: false } })
  assert.equal(agent.steers.length, 3)
})

await test('in-turn：steer 后成功要清 streak，且不因 sticky max-tokens 多发继续', async () => {
  const { agent, calls, emit } = await setupAutoContinue()
  const stream = calls.agentListeners.get('agent/assistant-stream')
  const stopping = calls.agentListeners.get('agent/turn-stopping')
  const errorTurn = { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } }
  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.equal(agent.followups.length, 1, '先建立一个待清理的旧失败 streak')
  emit({ id: agent.id }, { type: 'turn/start', data: { turn: 7 } })
  stream({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })
  stopping({ agent, turn: 7, signal: { aborted: false } })
  assert.equal(agent.steers.length, 1)
  // In 0.3 the loop keeps the first max-tokens as the Turn reason even when
  // a later steered Step finished normally. The last stream finish is current.
  stream({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } } })
  stopping({ agent, turn: 7, signal: { aborted: false } })
  emit({ id: agent.id }, { type: 'turn/end', data: { turn: 7, reason: { kind: 'max-tokens' } } })
  await sleep(20)
  assert.equal(agent.followups.length, 1, 'completed in-turn continuation must not produce an extra prompt')

  // A real user turn after this successful in-turn completion starts a fresh
  // failure streak; it must not be mistaken for an active auto-recovery loop.
  emit({ id: agent.id }, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'next task' }] } })
  emit({ id: agent.id }, { type: 'turn/start', data: { turn: 8 } })
  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.equal(agent.followups.length, 2, 'the next task may recover independently after in-turn success')
})

await test('in-turn：steer 后仍被截断则保留跨轮兜底', async () => {
  const { agent, calls, emit } = await setupAutoContinue()
  const stream = calls.agentListeners.get('agent/assistant-stream')
  const stopping = calls.agentListeners.get('agent/turn-stopping')
  emit({ id: agent.id }, { type: 'turn/start', data: { turn: 8 } })
  for (let i = 0; i < 4; i++) {
    stream({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })
    stopping({ agent, turn: 8, signal: { aborted: false } })
  }
  emit({ id: agent.id }, { type: 'turn/end', data: { turn: 8, reason: { kind: 'max-tokens' } } })
  await sleep(20)
  assert.equal(agent.steers.length, 3)
  assert.equal(agent.followups.length, 1, 'unresolved truncation still needs the next-turn fallback')
})

await test('apply：首次安装同时补 llm-deepseek.retryPolicy', async () => {
  const rows = [...llmRow({ mock: {} }), { ns: 'llm-deepseek', revision: 4, value: {} }]
  const { settings, calls } = makeFakeSettings(rows)
  const { ctx } = makeFakeCtx({ settings })
  await apply(ctx, { patience: 'long' })
  assert.equal(calls.mutate.length, 2, 'pi-ai 与 deepseek 各写一次')
  const deepseek = calls.mutate.find((call) => call.ns === 'llm-deepseek')
  assert.ok(deepseek, '必须覆盖 DeepSeek 官方 provider')
  assert.deepEqual(deepseek.ops, [{ op: 'set', path: ['retryPolicy'], value: PRESETS.long }])
})

await test('apply：llm-deepseek 已有 retryPolicy 时不覆盖', async () => {
  const rows = [
    ...llmRow({ mock: {} }),
    { ns: 'llm-deepseek', revision: 4, value: { retryPolicy: { mode: 'always' } } },
  ]
  const { settings, calls } = makeFakeSettings(rows)
  const { ctx } = makeFakeCtx({ settings })
  await apply(ctx, { patience: 'normal' })
  assert.equal(calls.mutate.length, 1, '只补 pi-ai，不碰手工配置的 deepseek')
  assert.equal(calls.mutate[0].ns, 'llm-pi-ai')
})

await test('apply：仅账号路由时补缺与切档都使用账号 revision', async () => {
  const rows = [{ ns: 'llm-deepseek-account', revision: 9, value: {} }]
  const { settings, calls } = makeFakeSettings(rows)
  const routes = []
  const services = {
    webServer: { register(spec) { routes.push(spec); return () => {} } },
    connection: {},
  }
  const { ctx } = makeFakeCtx({ settings, services })
  await apply(ctx, { patience: 'long' })
  assert.equal(calls.mutate.length, 1, 'account-only 首装必须补缺')
  assert.equal(calls.mutate[0].ns, 'llm-deepseek-account')
  assert.equal(calls.mutate[0].expectedRevision, 9)
  assert.deepEqual(rows[0].value.retryPolicy, PRESETS.long)

  rows[0].revision = 10
  rows[0].value.retryPolicy = structuredClone(PRESETS.off)
  const route = routes.find((entry) => entry.path === '/api/auto-retry/apply')
  const response = await callRoute(route, route.path, 'POST')
  assert.equal(response.status, 200, 'account-only 不能报无目标失败')
  assert.equal(response.body.ok, true)
  assert.equal(calls.mutate[1].expectedRevision, 10)
  assert.deepEqual(rows[0].value.retryPolicy, PRESETS.long)
})

await test('apply：三个 namespace 都以自身 revision 应用档位并保留首次手工策略', async () => {
  const rows = [
    { ns: LLM_NS, revision: 2, value: { providers: { mock: { retryPolicy: structuredClone(PRESETS.off) } } } },
    { ns: 'llm-deepseek', revision: 5, value: { retryPolicy: structuredClone(PRESETS.off) } },
    { ns: 'llm-deepseek-account', revision: 9, value: { retryPolicy: structuredClone(PRESETS.off) } },
  ]
  const { settings, calls } = makeFakeSettings(rows)
  const routes = []
  const services = { webServer: { register(spec) { routes.push(spec); return () => {} } }, connection: {} }
  const { ctx } = makeFakeCtx({ settings, services })
  await apply(ctx, { patience: 'always' })
  assert.equal(calls.mutate.length, 0, '首次补缺不覆盖任意 namespace 的手工策略')
  const route = routes.find((entry) => entry.path === '/api/auto-retry/apply')
  const response = await callRoute(route, route.path, 'POST')
  assert.equal(response.status, 200)
  assert.deepEqual(calls.mutate.map(({ ns, expectedRevision }) => [ns, expectedRevision]), [
    ['llm-pi-ai', 2], ['llm-deepseek', 5], ['llm-deepseek-account', 9],
  ])
  assert.deepEqual(rows[0].value.providers.mock.retryPolicy, PRESETS.always)
  assert.deepEqual(rows[1].value.retryPolicy, PRESETS.always)
  assert.deepEqual(rows[2].value.retryPolicy, PRESETS.always)
  assert.notEqual(rows[1].value.retryPolicy, rows[2].value.retryPolicy, '两个路由不能共享策略引用')
})

await test('apply：pi-ai 与账号同时缺策略时分别补缺', async () => {
  const rows = [...llmRow({ mock: {} }), { ns: 'llm-deepseek-account', revision: 6, value: {} }]
  const { settings, calls } = makeFakeSettings(rows)
  const { ctx } = makeFakeCtx({ settings })
  await apply(ctx, { patience: 'long' })
  assert.deepEqual(calls.mutate.map(({ ns, expectedRevision }) => [ns, expectedRevision]), [
    ['llm-pi-ai', 0], ['llm-deepseek-account', 6],
  ])
  assert.deepEqual(rows[1].value.retryPolicy, PRESETS.long)
})

await test('apply：账号 revision 冲突不得误报部分成功或覆盖手工值', async () => {
  const manual = { mode: 'normal', maxRetries: 3 }
  const rows = [
    ...llmRow({ mock: { retryPolicy: structuredClone(PRESETS.off) } }),
    { ns: 'llm-deepseek-account', revision: 9, value: { retryPolicy: structuredClone(PRESETS.off) } },
  ]
  const { settings, calls } = makeFakeSettings(rows, {
    beforeMutate(ns, _ops, expectedRevision) {
      if (ns !== 'llm-deepseek-account') return
      assert.equal(expectedRevision, 9)
      rows[1].revision = 10
      rows[1].value.retryPolicy = manual
      throw new Error('account namespace revision conflict')
    },
  })
  const routes = []
  const services = { webServer: { register(spec) { routes.push(spec); return () => {} } }, connection: {} }
  const { ctx } = makeFakeCtx({ settings, services })
  await apply(ctx, { patience: 'long' })
  const route = routes.find((entry) => entry.path === '/api/auto-retry/apply')
  const response = await callRoute(route, route.path, 'POST')
  assert.equal(response.status, 500)
  assert.equal(response.body.ok, false)
  assert.equal(calls.mutate.length, 2)
  assert.deepEqual(rows[0].value.providers.mock.retryPolicy, PRESETS.long)
  assert.deepEqual(rows[1].value.retryPolicy, manual)
})

await test('历史计数：插件重载后仍按连续失败上限收手', async () => {
  const events = Array.from({ length: 6 }, () => ({
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { code: 'SERVER' } } },
  }))
  const agent = makeFakeAgent('session-1', events)
  const { emit } = await setupAutoContinue({ maxConsecutive: 5 }, agent)
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } })
  await sleep(20)
  assert.equal(agent.followups.length, 0, '历史已有 6 次连续失败，超过 5 次上限')
})

await test('历史计数：最近一次 completed 之后重新计数', async () => {
  const events = [
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
  ]
  const agent = makeFakeAgent('session-1', events)
  const { emit } = await setupAutoContinue({ maxConsecutive: 5 }, agent)
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } })
  await sleep(20)
  assert.equal(agent.followups.length, 1, 'completed 之后应重新允许继续')
})

await test('历史计数：sticky max-tokens 后的成功同轮消息重置失败 streak', () => {
  const events = [
    { type: 'turn/end', data: { turn: 6, reason: { kind: 'error', error: { code: 'SERVER' } } } },
    { type: 'assistant/message', data: { turn: 7, step: 1, stream: [{ type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }] } },
    { type: 'assistant/message', data: { turn: 7, step: 2, stream: [{ type: 'chunk', time: 2, chunk: { type: 'finish', reason: { kind: 'stop' } } }] } },
    { type: 'turn/end', data: { turn: 7, reason: { kind: 'max-tokens' } } },
    { type: 'turn/end', data: { turn: 8, reason: { kind: 'error', error: { code: 'SERVER' } } } },
  ]
  const session = { seq: events.length, snapshotEvents: (from, to) => events.slice(from, to) }
  const isContinuable = (reason) => decideTurnAction(reason, readSettings(undefined)) === 'continue'
  assert.equal(countRecentFailures(session, isContinuable), 1)
  events[2].data.stream[0].chunk.reason.kind = 'max-tokens'
  assert.equal(countRecentFailures(session, isContinuable), 3, 'an unresolved final truncation is not a success boundary')
  events[2].data.stream[0].chunk.reason.kind = 'stop'
  events[2].data.turn = 70
  assert.equal(countRecentFailures(session, isContinuable), 3, 'a stop in another turn must not reset this turn')
})

await test('历史计数：人工消息重置连续失败计数', () => {
  const events = [
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'new task' }] } },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
  ]
  const session = { seq: events.length, snapshotEvents: () => events }
  assert.equal(countRecentFailures(session, (reason) => reason?.kind === 'error'), 1)
})

await test('历史计数：auto-retry 来源消息不重置连续失败计数', () => {
  const events = [
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
    { type: 'user/message', data: { source: { kind: 'auto-retry' }, content: [{ type: 'text', text: '继续' }] } },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
  ]
  const session = { seq: events.length, snapshotEvents: () => events }
  assert.equal(countRecentFailures(session, (reason) => reason?.kind === 'error'), 2)
})

await test('历史计数：优先用 snapshotEvents 一次取窗口', () => {
  const events = [
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'TIMEOUT' } } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
  ]
  let snapshotCalls = 0
  const session = {
    seq: events.length,
    snapshotEvents(from, to) {
      snapshotCalls += 1
      return events.slice(from, to)
    },
    eventAt() {
      throw new Error('有 snapshotEvents 时不应逐条读')
    },
  }
  const continuable = (reason) => reason?.kind === 'error'
  assert.equal(countRecentFailures(session, continuable), 2, '只数最近一次 completed 之后的两次失败')
  assert.equal(snapshotCalls, 1, '一次快照读完窗口')
})

await test('历史计数：老宿主只有 eventAt 时逐条回退，异常输入返回 0', () => {
  const events = [
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
  ]
  const legacy = { seq: events.length, eventAt: (index) => events[index] }
  assert.equal(countRecentFailures(legacy, (reason) => reason?.kind === 'error'), 2)

  assert.equal(countRecentFailures(undefined, () => true), 0)
  assert.equal(countRecentFailures({ seq: 3 }, () => true), 0, '没有任何读法时返回 0')
  assert.equal(countRecentFailures({ seq: 3, snapshotEvents: () => null }, () => true), 0, '非数组返回 0')
  assert.equal(
    countRecentFailures(
      {
        seq: 3,
        snapshotEvents() {
          throw new Error('read failed')
        },
      },
      () => true,
    ),
    0,
    '读取抛错时返回 0，不能打断 turn/end',
  )
})

await test('parseFallbacks：解析 provider/model、去重并丢弃非法项', () => {
  assert.deepEqual(parseFallbacks('p1/m1, p2/m2\np1/m1'), [
    { provider: 'p1', model: 'm1' },
    { provider: 'p2', model: 'm2' },
  ])
  assert.deepEqual(parseFallbacks('p1:m1; p2:m2'), [
    { provider: 'p1', model: 'm1' },
    { provider: 'p2', model: 'm2' },
  ])
  assert.deepEqual(parseFallbacks('bad, /m, p/'), [])
  assert.deepEqual(parseFallbacks(''), [])
  assert.deepEqual(parseFallbacks('p1/m1#high, p2/m2'), [
    { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
    { provider: 'p2', model: 'm2' },
  ])
  assert.deepEqual(parseFallbacks('openai:openai/gpt-4o#high'), [
    { provider: 'openai', model: 'openai/gpt-4o', reasoningEffort: 'high' },
  ])
})

await test('failover：失败后按顺序切备用模型，成功后重置', async () => {
  const selections = []
  const services = {
    sessionController: {
      agents: {
        selectForNextRequest(agent, selected) {
          selections.push(selected)
        },
      },
    },
  }
  const { agent, emit } = await setupAutoContinue(
    { failover: true, fallbacks: 'p2/m2,p3/m3', healthCooldownSec: 0 },
    undefined,
    services,
  )
  const errorTurn = { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } } }

  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.deepEqual(selections[0], { provider: 'p2', model: 'm2' })
  assert.equal(agent.followups.length, 1)

  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.deepEqual(selections[1], { provider: 'p3', model: 'm3' })

  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.deepEqual(selections[2], { provider: 'p2', model: 'm2' }, '成功后从第一个备用模型重新开始')
})

await test('failover：DSH ≥ 0.2.2 走 agent.model.select（selectForNextRequest 已移除）', async () => {
  const selected = []
  const agent = makeFakeAgent()
  agent.model = {
    select(selection) {
      selected.push(selection)
    },
  }
  // 新宿主上 sessionController.agents 已没有 selectForNextRequest
  const services = { sessionController: { agents: {} } }
  const { emit } = await setupAutoContinue(
    { failover: true, fallbacks: 'p2/m2,p3/m3', healthCooldownSec: 0 },
    agent,
    services,
  )
  const errorTurn = { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } } }

  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.deepEqual(selected[0], { provider: 'p2', model: 'm2' })
  assert.equal(agent.followups.length, 1)

  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.deepEqual(selected[1], { provider: 'p3', model: 'm3' }, '下一个备用模型')

  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.deepEqual(selected[2], { provider: 'p2', model: 'm2' }, '成功后从第一个备用模型重新开始')
})

await test('failover：新旧选型入口都不存在时不切模型、不抛错', async () => {
  const services = { sessionController: { agents: {} } }
  const { agent, emit } = await setupAutoContinue(
    { failover: true, fallbacks: 'p2/m2' },
    undefined,
    services,
  )
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } })
  await sleep(20)
  assert.equal(agent.followups.length, 1, '换不了模型也要继续')
})

await test('failover：开关关闭时不切模型', async () => {
  const selections = []
  const services = {
    sessionController: { agents: { selectForNextRequest(agent, selected) { selections.push(selected) } } },
  }
  const { agent, emit } = await setupAutoContinue({ failover: false, fallbacks: 'p2/m2' }, undefined, services)
  emit({ id: agent.id }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } })
  await sleep(20)
  assert.equal(selections.length, 0)
  assert.equal(agent.followups.length, 1, '不换模型也要继续')
})

await test('冷会话扫描：启动后恢复最近失败会话', async () => {
  const agent = makeFakeAgent('cold-1')
  let resolved = false
  const agents = {
    get(id) {
      return id === 'cold-1' && resolved ? agent : undefined
    },
    list() {
      return []
    },
  }
  const services = {
    sessionController: {
      async list() {
        return { items: [{ sessionId: 'cold-1', updatedAt: Date.now() }] }
      },
      async inspect() {
        return {
          events: [
            { type: 'turn/start' },
            { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
          ],
        }
      },
      async resolveAgent() {
        resolved = true
        return { agent }
      },
    },
  }
  const { settings } = makeFakeSettings(llmRow({ mock: { retryPolicy: { mode: 'normal', maxRetries: 0 } } }))
  const { ctx, calls } = makeFakeCtx({ settings, agents, services })
  await apply(ctx, {
    patience: 'normal',
    autoContinue: true,
    continueDelaySec: 0,
    maxConsecutive: 5,
    scanOnBoot: true,
    bootScanDelayMs: 5,
  })
  await sleep(80)
  assert.equal(agent.followups.length, 1, '冷会话应被唤醒并补一条继续')
  assert.ok(calls.infos.some((line) => line.includes('boot scan recovered')))
})

await test('冷会话扫描：DSH ≥ 0.2.2 用 sessionQuery.readSession（inspect 已移除）', async () => {
  const agent = makeFakeAgent('cold-2')
  let resolved = false
  const agents = {
    get(id) {
      return id === 'cold-2' && resolved ? agent : undefined
    },
    list() {
      return []
    },
  }
  const services = {
    sessionController: {
      async list() {
        return { items: [{ sessionId: 'cold-2', updatedAt: Date.now() }] }
      },
      // 新宿主上没有 inspect
      async resolveAgent() {
        resolved = true
        return { agent }
      },
    },
    sessionQuery: {
      async readSession() {
        return {
          events: [
            { type: 'turn/start' },
            { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
          ],
        }
      },
    },  }
  const { settings } = makeFakeSettings(llmRow({ mock: { retryPolicy: { mode: 'normal', maxRetries: 0 } } }))
  const { ctx, calls } = makeFakeCtx({ settings, agents, services })
  await apply(ctx, {
    patience: 'normal',
    autoContinue: true,
    continueDelaySec: 0,
    maxConsecutive: 5,
    scanOnBoot: true,
    bootScanDelayMs: 5,
  })
  await sleep(80)
  assert.equal(agent.followups.length, 1, '冷会话应被唤醒并补一条继续')
  assert.ok(calls.infos.some((line) => line.includes('boot scan recovered')))
})

await test('冷会话扫描：冷读补出的 turn/end(interrupted) 按中断恢复', async () => {
  const agent = makeFakeAgent('cold-3')
  let resolved = false
  const agents = {
    get(id) {
      return id === 'cold-3' && resolved ? agent : undefined
    },
    list() {
      return []
    },
  }
  const services = {
    sessionController: {
      async list() {
        return { items: [{ sessionId: 'cold-3', updatedAt: Date.now() }] }
      },
      async resolveAgent() {
        resolved = true
        return { agent }
      },
    },
    sessionQuery: {
      async readSession() {
        return {
          events: [
            { type: 'turn/start' },
            // session-query 的冷读会为中断回合补这条
            { type: 'turn/end', data: { reason: { kind: 'interrupted' } } },
          ],
        }
      },
    },
  }
  const { settings } = makeFakeSettings(llmRow({ mock: { retryPolicy: { mode: 'normal', maxRetries: 0 } } }))
  const { ctx, calls } = makeFakeCtx({ settings, agents, services })
  await apply(ctx, {
    patience: 'normal',
    autoContinue: true,
    continueDelaySec: 0,
    maxConsecutive: 5,
    scanOnBoot: true,
    bootScanDelayMs: 5,
  })
  await sleep(80)
  assert.equal(agent.followups.length, 1, '中断回合也要继续')
  assert.ok(calls.infos.some((line) => line.includes('boot scan recovered')))
})

await test('冷会话扫描：官方 session-auto-resume 接手中断轮次，插件仍恢复终态错误', async () => {
  const openAgent = makeFakeAgent('official-open')
  const interruptedAgent = makeFakeAgent('official-interrupted')
  const errorAgent = makeFakeAgent('plugin-error')
  const agentById = new Map([
    [openAgent.id, openAgent],
    [interruptedAgent.id, interruptedAgent],
    [errorAgent.id, errorAgent],
  ])
  const resolved = new Set()
  const agents = {
    get(id) {
      // Simulate official auto-resume loading the stale terminal marker first.
      if (id === errorAgent.id) return errorAgent
      return resolved.has(id) ? agentById.get(id) : undefined
    },
    list() { return [] },
  }
  const sessions = [openAgent.id, interruptedAgent.id, errorAgent.id]
  const readCount = new Map()
  const services = {
    sessionAutoResume: {},
    sessionController: {
      async list() {
        return { items: sessions.map((sessionId) => ({ sessionId, updatedAt: Date.now() })) }
      },
      async resolveAgent(sessionId) {
        resolved.add(sessionId)
        return { agent: agentById.get(sessionId) }
      },
    },
    sessionQuery: {
      async readSession(sessionId) {
        readCount.set(sessionId, (readCount.get(sessionId) ?? 0) + 1)
        if (sessionId === openAgent.id) return { events: [{ type: 'turn/start' }] }
        if (sessionId === interruptedAgent.id) return { events: [
          { type: 'turn/start' },
          { type: 'turn/end', data: { reason: { kind: 'interrupted' } } },
        ] }
        return { events: [
          { type: 'turn/start' },
          { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
        ] }
      },
    },
  }
  const { settings } = makeFakeSettings(llmRow({ mock: { retryPolicy: { mode: 'normal', maxRetries: 0 } } }))
  const { ctx, calls } = makeFakeCtx({ settings, agents, services })
  await apply(ctx, {
    patience: 'normal', autoContinue: true, continueDelaySec: 0,
    maxConsecutive: 5, scanOnBoot: true, bootScanDelayMs: 5,
  })
  await sleep(80)

  assert.equal(openAgent.followups.length, 0, 'official startup recovery owns the open turn')
  assert.equal(interruptedAgent.followups.length, 0, 'official startup recovery owns the interrupted turn')
  assert.equal(errorAgent.followups.length, 1, 'the plugin still recovers a terminal retryable error')
  assert.equal(resolved.has(openAgent.id), false, 'open session should not be resumed by the plugin')
  assert.equal(resolved.has(interruptedAgent.id), false, 'interrupted session should not be resumed by the plugin')
  assert.equal(resolved.has(errorAgent.id), false, 'the already-loaded idle Agent should be reused')
  assert.ok(calls.infos.some((line) => line.includes('boot scan recovered')))
})

await test('冷会话扫描：官方先加载后遗忘的终态错误仍可被插件恢复', async () => {
  const agent = makeFakeAgent('official-loaded-error')
  let resolved = 0
  const agents = { get: () => agent, list: () => [agent] }
  const services = {
    sessionAutoResume: {},
    sessionController: {
      async list() { return { items: [{ sessionId: agent.id, updatedAt: Date.now() }] } },
      async resolveAgent() { resolved += 1; return { agent } },
    },
    sessionQuery: { async readSession() { return { events: [
      { type: 'turn/start' },
      { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
    ] } } },
  }
  const { settings } = makeFakeSettings(llmRow({ mock: { retryPolicy: structuredClone(PRESETS.normal) } }))
  const { ctx } = makeFakeCtx({ settings, agents, services })
  await apply(ctx, { patience: 'normal', autoContinue: true, continueDelaySec: 0, scanOnBoot: true, bootScanDelayMs: 5 })
  await sleep(80)
  assert.equal(agent.followups.length, 1)
  assert.equal(resolved, 0, 'reuse the already-loaded idle Agent instead of resuming it again')
})

await test('冷会话扫描：卸载时已进入异步读取的旧扫描不得发送继续', async () => {
  const agent = makeFakeAgent('scan-disposed')
  const reading = Promise.withResolvers()
  const released = Promise.withResolvers()
  let resolved = 0
  const agents = { get: () => resolved ? agent : undefined, list: () => [] }
  const services = {
    sessionController: {
      async list() { return { items: [{ sessionId: agent.id, updatedAt: Date.now() }] } },
      async resolveAgent() { resolved += 1; return { agent } },
    },
    sessionQuery: { async readSession() { reading.resolve(); return released.promise } },
  }
  const { settings } = makeFakeSettings(llmRow({ mock: { retryPolicy: structuredClone(PRESETS.normal) } }))
  const { ctx, calls } = makeFakeCtx({ settings, agents, services })
  await apply(ctx, { patience: 'normal', autoContinue: true, continueDelaySec: 0, scanOnBoot: true, bootScanDelayMs: 0 })
  const hold = setTimeout(() => reading.reject(new Error('scan did not start')), 1000)
  try { await reading.promise } finally { clearTimeout(hold) }
  for (const cleanup of calls.disposers.toReversed()) await cleanup()
  released.resolve({ events: [
    { type: 'turn/start' },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
  ] })
  await sleep(20)
  assert.equal(resolved, 0, 'a disposed scan must not resolve/create an Agent after its read completes')
  assert.equal(agent.followups.length, 0)
})

await test('冷会话扫描：agents 子级重新注入后仍能启动新一代扫描', async () => {
  const agent = makeFakeAgent('scan-reinjected')
  let resolved = 0
  let reads = 0
  const releaseFirst = Promise.withResolvers()
  const agents = {
    get(id) { return id === agent.id && resolved > 0 ? agent : undefined },
    list() { return [] },
  }
  const services = {
    sessionController: {
      async list() { return { items: [{ sessionId: agent.id, updatedAt: Date.now() }] } },
      async resolveAgent() { resolved += 1; return { agent } },
    },
    sessionQuery: {
      async readSession() {
        reads += 1
        if (reads === 1) {
          return releaseFirst.promise
        }
        return { events: [
          { type: 'turn/start' },
          { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } },
        ] }
      },
    },
  }
  const { settings } = makeFakeSettings(llmRow({ mock: { retryPolicy: structuredClone(PRESETS.normal) } }))
  const { ctx, calls } = makeFakeCtx({ settings, agents, services })
  await apply(ctx, { patience: 'normal', autoContinue: true, continueDelaySec: 0, scanOnBoot: true, bootScanDelayMs: 5 })
  await sleep(40)
  assert.equal(reads, 1, 'the first scope must begin its cold read')
  for (const cleanup of calls.agentDisposers.splice(0).reverse()) await cleanup()
  releaseFirst.resolve({ events: [{ type: 'turn/start' }] })
  await sleep(10)
  calls.agentCallback(calls.agentContext)
  await sleep(80)
  assert.equal(reads, 2, 'the replacement agent scope starts a fresh scan')
  assert.equal(agent.followups.length, 1)
})

await test('路由健康：失败过的备用在冷却期内跳过', async () => {
  const selections = []
  const services = {
    sessionController: { agents: { selectForNextRequest(agent, selected) { selections.push(selected) } } },
  }
  const { agent, emit } = await setupAutoContinue(
    { failover: true, fallbacks: 'p2/m2,p3/m3', healthCooldownSec: 300, maxConsecutive: 5 },
    undefined,
    services,
  )
  const errorTurn = { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } }
  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  emit({ id: agent.id }, errorTurn)
  await sleep(20)
  assert.deepEqual(selections, [
    { provider: 'p2', model: 'm2' },
    { provider: 'p3', model: 'm3' },
  ], 'p2 失败后冷却，第三次没有健康候选可切')
  assert.equal(agent.followups.length, 3, '没有候选时仍继续')
})

/** Capture the real plugin's routes with the installed Host registration contract. */
async function setupRoutes(extraServices = {}, { serviceAvailable = false } = {}) {
  const routes = []
  const trace = { legacyRejectionCalls: 0 }
  const services = {
    webServer: {
      register(spec) {
        routes.push(spec)
        return () => {}
      },
    },
    // Kept only to detect accidental use of the removed shim in a regression test.
    connection: { requestRejection() { trace.legacyRejectionCalls += 1; return undefined } },
    ...extraServices,
  }
  const { settings, calls: settingsCalls } = makeFakeSettings([
    ...llmRow({ mock: { retryPolicy: structuredClone(PRESETS.normal) } }),
    { ns: 'llm-deepseek', revision: 4, value: { retryPolicy: structuredClone(PRESETS.normal) } },
  ])
  const { ctx } = makeFakeCtx({ serviceAvailable, settings, services })
  await apply(ctx, { patience: 'normal' })
  return { routes, trace, settingsCalls }
}

async function setupVersionRoute() {
  const { routes } = await setupRoutes()
  const route = routes.find((item) => item.path === '/api/auto-retry/version')
  assert.ok(route, '必须注册 /api/auto-retry/version')
  return route
}

async function callRoute(route, url, method = 'GET', peer = { principal: { kind: 'owner' } }) {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name] = value
    },
    end(body) {
      this.body = body ?? ''
    },
  }
  await route.handler({ method, url }, res, peer)
  return { status: res.statusCode, body: JSON.parse(res.body) }
}

await test('HTTP routes：三个路由都声明 required auth 且不调用旧 rejection shim', async () => {
  const { routes, trace, settingsCalls } = await setupRoutes({
    modelController: { async catalog() { return { groups: [], failures: [], default: {} } } },
  }, { serviceAvailable: true })
  assert.equal(routes.length, 3)
  assert.deepEqual(routes.map((route) => route.auth), ['required', 'required', 'required'])
  for (const route of routes) {
    const method = route.path.endsWith('/apply') ? 'POST' : 'GET'
    const result = await callRoute(route, route.path, method)
    assert.equal(result.status, 200, `an admitted owner must reach ${route.path}`)
    assert.equal(result.body.ok, true)
  }
  assert.equal(settingsCalls.mutate.length, 2, 'the admitted apply route reaches both settings namespaces')
  assert.equal(trace.legacyRejectionCalls, 0, 'WebServer auth replaces requestRejection')
})

await test('HTTP routes：只有已认证 owner Peer 可应用设置或读取插件路由', async () => {
  let catalogReads = 0
  const originalFetch = globalThis.fetch
  let versionFetches = 0
  globalThis.fetch = async () => {
    versionFetches += 1
    throw new Error('unauthorized request must not fetch version tags')
  }
  try {
    const { routes, settingsCalls } = await setupRoutes({
      modelController: { async catalog() { catalogReads += 1; return { groups: [], failures: [], default: {} } } },
    }, { serviceAvailable: true })
    for (const route of routes) {
      const method = route.path.endsWith('/apply') ? 'POST' : 'GET'
      const url = route.path + (route.path.endsWith('/version') ? '?check=1' : '')
      const noPeer = await callRoute(route, url, method, null)
      assert.equal(noPeer.status, 401, `missing Peer must be rejected: ${route.path}`)
      assert.equal(noPeer.body.code, 'unauthorized')
      const reader = await callRoute(route, url, method, { principal: { kind: 'reader' } })
      assert.equal(reader.status, 403, `non-owner Peer must be denied: ${route.path}`)
      assert.equal(reader.body.code, 'forbidden')
    }
    assert.equal(settingsCalls.mutate.length, 0)
    assert.equal(catalogReads, 0)
    assert.equal(versionFetches, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

await test('模型目录：优先使用 modelController.catalog 并保留返回字段', async () => {
  const catalog = { groups: [{ id: 'p', name: 'Provider', models: [{ id: 'm', name: 'Model' }] }], failures: [{ id: 'bad', message: 'unavailable' }], default: { provider: 'p', model: 'm' } }
  const { routes } = await setupRoutes({
    modelController: { async catalog() { return catalog } },
    sessionController: { modelCatalog() { throw new Error('legacy API must not run') } },
  })
  const route = routes.find((entry) => entry.path.endsWith('/catalog'))
  const result = await callRoute(route, route.path)
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { ok: true, ...catalog })
})

await test('模型目录：仅当新入口缺席时回退到 sessionController.modelCatalog', async () => {
  const catalog = { groups: [{ id: 'old', models: [{ id: 'm' }] }], default: { provider: 'old', model: 'm' } }
  const { routes } = await setupRoutes({ sessionController: { async modelCatalog() { return catalog } } })
  const route = routes.find((entry) => entry.path.endsWith('/catalog'))
  const result = await callRoute(route, route.path)
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.groups, catalog.groups)
})

await test('模型目录：新入口报错不得静默调用旧入口，两者缺席返回503', async () => {
  const { routes } = await setupRoutes({
    modelController: { async catalog() { throw new Error('catalog failed') } },
    sessionController: { modelCatalog() { throw new Error('unexpected fallback') } },
  })
  const route = routes.find((entry) => entry.path.endsWith('/catalog'))
  const failure = await callRoute(route, route.path)
  assert.equal(failure.status, 500)
  assert.match(failure.body.error, /catalog failed/)
  const { routes: absentRoutes } = await setupRoutes()
  const absent = absentRoutes.find((entry) => entry.path.endsWith('/catalog'))
  assert.equal((await callRoute(absent, absent.path)).status, 503)
})

await test('版本路由：不检查时只回当前版本，不联网', async () => {
  const route = await setupVersionRoute()
  const originalFetch = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    throw new Error('不应联网')
  }
  try {
    const { status, body } = await callRoute(route, '/api/auto-retry/version')
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(typeof body.current, 'string')
    assert.equal(body.checked, false)
    assert.equal(body.latest, null)
    assert.equal(called, 0, '默认不发起网络请求')
  } finally {
    globalThis.fetch = originalFetch
  }
})

await test('版本路由：检查时读 GitHub tags 并判断有更新', async () => {
  const route = await setupVersionRoute()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    assert.ok(String(url).includes('api.github.com'), '先查 API')
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify([{ name: 'v0.6.7' }, { name: 'v99.0.0' }]),
    }
  }
  try {
    const { body } = await callRoute(route, '/api/auto-retry/version?check=1')
    assert.equal(body.checked, true)
    assert.equal(body.latest, '99.0.0')
    assert.equal(body.source, 'api')
    assert.equal(body.updateAvailable, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

await test('版本路由：API 失败时退到 tags.atom', async () => {
  const route = await setupVersionRoute()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.github.com')) {
      return { ok: false, status: 403, text: async () => '' }
    }
    return {
      ok: true,
      status: 200,
      text: async () => '<feed><entry><title>v0.6.7</title></entry><entry><title>v99.0.0</title></entry></feed>',
    }
  }
  try {
    const { body } = await callRoute(route, '/api/auto-retry/version?check=1')
    assert.equal(body.source, 'atom')
    assert.equal(body.latest, '99.0.0')
  } finally {
    globalThis.fetch = originalFetch
  }
})

if (failures.length > 0) {
  console.error(`\n${failures.length} failed, ${passed} passed`)
  for (const { label } of failures) console.error(`  FAILED: ${label}`)
  process.exitCode = 1
} else {
  console.log(`\n${passed} passed`)
}
