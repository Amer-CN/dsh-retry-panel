/**
 * dsh-auto-retry —— Host 侧（插件本体）。
 *
 * 本插件**不自己实现重试**。真正的重试由 DSH 自带的 `@deepseek-ai/dsh-llm-retry`
 * 执行（默认对 RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT / EMPTY_RESPONSE 生效）。
 * Host 侧只做一件事：把用户在设置面板里选的「耐心程度」（本插件 Config 的
 * `patience` 字段）翻译成 `llm-pi-ai` 下每个 provider 的 `retryPolicy`。
 *
 * 为什么写进 `llm-pi-ai` 而不是自己的命名空间：retryPolicy 是 `dsh-llm-retry`
 * 认的官方字段，写在 provider 上才会被它读到；本插件只是「代用户填表」，
 * 不参与重试决策。`llm-pi-ai` 的 `providers` 整体是 `.volatile()` 字段，
 * 因此 `settings.mutate()` 可以合法改写它。
 *
 * 设计约束（见 SPEC.md）：
 *   - 只依赖 `@deepseek-ai/schemastery` 与 Node 内置能力，不 import cordis / dsh-*；
 *   - `inject = []`，不硬依赖 settings：headless profile 没有设置面板时必须静默跳过；
 *   - 所有 settings 操作都 try/catch + logger.warn，任何异常都不能让插件加载失败。
 *
 * @module dsh-auto-retry
 */
import z from '@deepseek-ai/schemastery'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

import {
  VERSION_RETRY_MS,
  VERSION_TTL_MS,
  isFresh,
  pickLatest,
  pickLatestFromAtom,
  updateAvailable,
} from './version-core.js'

/** 插件名。同时是 `cordis.patch.yml` 的 entry id、设置表单的 entryId、事件里的 ns。 */
export const name = 'auto-retry'

/**
 * 不硬依赖任何服务。
 *
 * settings 服务只在 desktop / web profile 里存在（headless 不挂设置面板）。
 * 把它写进 `inject` 会让 headless 下整条插件行不加载；正确做法是在 apply 里
 * 用 `ctx.inject(['settings'], ...)` 注册一段**可选**子级。
 */
export const inject = []

/**
 * 重试退避参数：与 `dsh-llm-retry` 的 retryPolicy.backoff 同形。
 *
 * 三个字段都带上，避免上游缺省值随版本漂移；数值取保守的指数退避 + 抖动。
 * initialDelayMs 1s、maxDelayMs 60s、jitterRatio 0.2（±20% 抖动，防惊群）。
 */
const BACKOFF = { initialDelayMs: 1000, maxDelayMs: 60000, jitterRatio: 0.2 }

/** 更新检查只读 GitHub 的公开 tag 列表，不下载、不安装。 */
const UPDATE_REPO = 'Amer-CN/dsh-retry-panel'
const UPDATE_TAGS_API = `https://api.github.com/repos/${UPDATE_REPO}/tags?per_page=100`
const UPDATE_TAGS_ATOM = `https://github.com/${UPDATE_REPO}/tags.atom`
const UPDATE_TIMEOUT_MS = 5000

/**
 * 默认重试码集合。
 *
 * 比 DSH 内置默认多了 QUOTA / PI_AI_ERROR / UNKNOWN：
 * - 很多网关把瞬时 429 capacity/tpm 写成 `insufficient_quota`，DSH 会归到 QUOTA；
 *   QUOTA 不在内置集合里会导致一次都不重试（社区已多次踩到）。
 * - PI_AI_ERROR / UNKNOWN 是未知网关错误的兜底，重试有概率恢复。
 * 真正的余额耗尽也会被重试，但有 maxRetries 上限；「死磕」档本来就不限次数。
 */
const RETRYABLE_CODES = [
  'EMPTY_RESPONSE',
  'MALFORMED_RESPONSE',
  'INVALID_TOOL_ARGUMENTS',
  'RATE_LIMIT',
  'QUOTA',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'STREAM_CLOSED',
  'PI_AI_ERROR',
  'UNKNOWN',
]

const PERSISTENT_RETRYABLE_CODES = RETRYABLE_CODES.filter((code) => code !== 'QUOTA')

/** 压缩把整轮吞掉（检查点后零产出 completed）时的续跑提示。 */
const COMPACTION_CONTINUE_TEXT = '请按最近的检查点继续动手，不要重复已经完成的工作。'
/** 单轮内 max-tokens 续写的提示。 */
const IN_TURN_CONTINUE_TEXT = '继续写，从刚才截断的地方接着输出，不要重复已经写过的内容。'
/** 单轮内最多同轮续写次数；超过后放行 turn/end，交给跨轮兜底。 */
const IN_TURN_LIMIT = 3
/** 启动/续跑时，最多回看多少条会话事件来恢复「连续失败次数」。 */
const HISTORY_SCAN_LIMIT = 400

export const PRESETS = {
  off: {
    mode: 'normal',
    maxRetries: 0,
    retryableCodes: [...RETRYABLE_CODES],
    backoff: { ...BACKOFF },
  },
  normal: {
    mode: 'normal',
    maxRetries: 10,
    retryableCodes: [...RETRYABLE_CODES],
    backoff: { ...BACKOFF },
  },
  long: {
    mode: 'normal',
    maxRetries: 40,
    retryableCodes: [...RETRYABLE_CODES],
    backoff: { ...BACKOFF },
  },
  // “死磕”用极大 normal 预算而不是 mode: always：always 会重试认证、拒答、
  // 上下文等永久错误，normal + 显式瞬时码既保留长期重试，又能让永久错误停止。
  always: {
    mode: 'normal',
    maxRetries: 999,
    retryableCodes: [...PERSISTENT_RETRYABLE_CODES],
    backoff: { ...BACKOFF },
  },
}

/** 合法档位；顺序即设置卡片的展示顺序（normal 为日常默认）。 */
const PATIENCE_IDS = ['off', 'normal', 'long', 'always']
const DEFAULT_PATIENCE = 'normal'

/** 目标命名空间：pi-ai 的每个 provider 都写 `retryPolicy`。 */
const LLM_NS = 'llm-pi-ai'
/** DeepSeek 官方 provider 的 settings 命名空间，`retryPolicy` 是顶层字段。 */
const DEEPSEEK_NS = 'llm-deepseek'
/** 账号路由与 API-key 路由各自保存顶层策略和独立 revision。 */
const DEEPSEEK_ACCOUNT_NS = 'llm-deepseek-account'
const SINGLE_PROVIDER_NAMESPACES = [DEEPSEEK_NS, DEEPSEEK_ACCOUNT_NS]

/**
 * 插件 Config。
 *
 * `.volatile()` 是设置面板能编辑该字段的**唯一**方式（0.2.0-rc.2 起），必须保留。
 * 在 apply 收到的 config 上，这个字段是引用而不是普通值，读法见 readPatience()。
 */
export const Config = z.object({
  patience: z
    .string()
    .default('normal')
    .volatile()
    .description('断线重试耐心：off / normal / long / always'),
  autoContinue: z
    .boolean()
    .default(true)
    .volatile()
    .description('回合失败后自动发送“继续”'),
  continueDelaySec: z
    .number()
    .default(5)
    .volatile()
    .description('自动继续前等待的秒数（0~600）'),
  maxConsecutive: z
    .number()
    .default(5)
    .volatile()
    .description('最多连续自动继续次数（1~50）'),
  continueText: z
    .string()
    .default('继续')
    .volatile()
    .description('自动继续时发送的文本'),
  failover: z
    .boolean()
    .default(false)
    .volatile()
    .description('失败后切换备用模型'),
  fallbacks: z
    .string()
    .default('')
    .volatile()
    .description('备用模型列表（provider/model，逗号或换行分隔）'),
  scanOnBoot: z
    .boolean()
    .default(true)
    .volatile()
    .description('启动时扫描并恢复被中断的任务'),
  healthCooldownSec: z
    .number()
    .default(300)
    .volatile()
    .description('备用模型失败后的冷却秒数'),
  bootScanDelayMs: z
    .number()
    .default(2000)
    .volatile()
    .description('冷启动扫描延迟（毫秒，内部用）'),
  continueOnMaxTokens: z
    .boolean()
    .default(true)
    .volatile()
    .description('输出被截断时也自动继续'),
  idleWatchdog: z
    .boolean()
    .default(false)
    .volatile()
    .description('卡住不动时取消当前请求并自动继续'),
  idleTimeoutSec: z
    .number()
    .default(180)
    .volatile()
    .description('无活动判定秒数（30~600）'),
})

/**
 * 把任意输入归一到合法档位；非法值回 `normal`（与面板默认档一致）。
 *
 * @param {unknown} raw
 * @returns {'off'|'normal'|'long'|'always'}
 */
export function normalizePatience(raw) {
  return PATIENCE_IDS.includes(raw) ? raw : DEFAULT_PATIENCE
}

/**
 * 读当前生效的耐心档位。
 *
 * `.volatile()` 字段在 config 上是稳定引用，必须每次重新 `.get()`，不能缓存；
 * 兼容三种形态：引用 `{ get() }`、普通字符串、config 缺失/半截对象。
 * 读取本身抛错时也回 `normal` —— 配置读失败不能把插件带崩。
 *
 * @param {{ patience?: unknown }|undefined|null} config
 * @returns {'off'|'normal'|'long'|'always'}
 */
export function readPatience(config) {
  let raw
  try {
    const ref = config?.patience
    raw = ref && typeof ref.get === 'function' ? ref.get() : ref
  } catch {
    return DEFAULT_PATIENCE
  }
  return normalizePatience(raw)
}

/** 解包 volatile 引用；读失败返回 undefined，让调用方走默认值。 */
function configValue(ref) {
  try {
    return ref && typeof ref.get === 'function' ? ref.get() : ref
  } catch {
    return undefined
  }
}

/** 整数归一：非有限数回默认值，越界夹到边界。 */
export function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

/** 自动继续的文本：去首尾空白、限长 200、空串回「继续」。 */
function normalizeContinueText(value) {
  if (typeof value !== 'string') return '继续'
  const text = value.trim()
  if (text === '') return '继续'
  return text.slice(0, 200)
}

/**
 * 读当前全部设置（每次重新解包 volatile 引用）。
 * @param {object|undefined|null} config 插件 config
 * @returns {{patience:string, autoContinue:boolean, continueDelaySec:number, maxConsecutive:number, continueText:string, continueOnMaxTokens:boolean, idleWatchdog:boolean, idleTimeoutSec:number}}
 */
export function readSettings(config) {
  return {
    patience: readPatience(config),
    autoContinue: configValue(config?.autoContinue) !== false,
    continueDelaySec: clampInt(configValue(config?.continueDelaySec), 0, 600, 5),
    maxConsecutive: clampInt(configValue(config?.maxConsecutive), 1, 50, 5),
    continueText: normalizeContinueText(configValue(config?.continueText)),
    failover: configValue(config?.failover) === true,
    fallbacks: typeof configValue(config?.fallbacks) === 'string' ? configValue(config?.fallbacks) : '',
    scanOnBoot: configValue(config?.scanOnBoot) !== false,
    healthCooldownSec: clampInt(configValue(config?.healthCooldownSec), 0, 3600, 300),
    bootScanDelayMs: clampInt(configValue(config?.bootScanDelayMs), 0, 60000, 2000),
    continueOnMaxTokens: configValue(config?.continueOnMaxTokens) !== false,
    idleWatchdog: configValue(config?.idleWatchdog) === true,
    idleTimeoutSec: clampInt(configValue(config?.idleTimeoutSec), 30, 600, 180),
  }
}

/** 这些失败重试/继续都不会成功，必须人工处理。 */
const PERMANENT_CODES = new Set([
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
])

/**
 * 失败是否属于「重试也没用」的永久性错误。
 * 先看稳定 code，再用文本兜底（网关经常把内容塞进 message）。
 * @param {{code?:string, message?:string}|undefined|null} failure
 */
export function isPermanentFailure(failure) {
  if (!failure || typeof failure !== 'object') return false
  const code = String(failure.code ?? '').toUpperCase()
  if (PERMANENT_CODES.has(code)) return true
  const text = `${code} ${String(failure.message ?? '')}`.toLowerCase()
  return (
    /auth|unauthor|forbidden|credential|api[_ -]?key|permission/.test(text) ||
    /insufficient.*(balance|quota)|billing|payment|quota.*exceed/.test(text) ||
    /model.*not.*found|unknown[_ -]?model/.test(text) ||
    /context.*(length|limit|overflow|exceed)|token.*limit|max.*context/.test(text) ||
    /invalid[_ -]?request|bad[_ -]?request/.test(text)
  )
}

/**
 * 连续失败时逐步拉长等待：base × 2^streak，封顶 10 分钟。
 * @param {{continueDelaySec:number}} settings
 * @param {number} streak 已连续自动继续的次数
 */
export function continueDelayMs(settings, streak) {
  const base = Math.max(0, Number(settings?.continueDelaySec) || 0) * 1000
  const exponent = Math.min(Math.max(0, Math.trunc(streak)), 8)
  return Math.min(base * 2 ** exponent, 600000)
}

/** 模板占位符：{code} {kind} {attempt} {tool}。缺失的占位符填空串。 */
export function fillContinueText(template, context = {}) {
  const text = typeof template === 'string' && template.trim() !== '' ? template : '继续'
  return text
    .replace(/\{code\}/g, context.code ?? '')
    .replace(/\{kind\}/g, context.kind ?? '')
    .replace(/\{attempt\}/g, context.attempt !== undefined ? String(context.attempt) : '')
    .replace(/\{tool\}/g, context.tool ?? '')
}

/**
 * 解析备用模型列表：`provider/model` 或 `provider:model`，逗号/分号/换行分隔。
 * 去重并丢弃不完整项。
 * @param {unknown} raw
 * @returns {Array<{provider:string, model:string}>}
 */
export function parseFallbacks(raw) {
  const items = String(raw ?? '')
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter((item) => item !== '')
  const result = []
  const seen = new Set()
  for (const item of items) {
    const hash = item.indexOf('#')
    const route = hash >= 0 ? item.slice(0, hash).trim() : item
    const effort = hash >= 0 ? item.slice(hash + 1).trim() : ''
    const slash = route.indexOf('/')
    const colon = route.indexOf(':')
    const index = slash < 0 ? colon : colon < 0 ? slash : Math.min(slash, colon)
    if (index <= 0 || index >= route.length - 1) continue
    const provider = route.slice(0, index).trim()
    const model = route.slice(index + 1).trim()
    if (provider === '' || model === '') continue
    const key = `${provider}/${model}#${effort}`
    if (seen.has(key)) continue
    seen.add(key)
    const candidate = { provider, model }
    if (effort !== '') candidate.reasoningEffort = effort
    result.push(candidate)
  }
  return result
}

/**
 * 幂等护栏：如果失败前最后一次工具调用没有结果，提醒模型先核验再继续，
 * 避免崩溃在半途的 `git push` / 写文件被无脑重跑。
 * @param {string} text
 * @param {{name:string, result:boolean}|undefined} lastTool
 */
export function applyToolGuard(text, lastTool) {
  if (!lastTool || lastTool.result === true) return text
  return `${text}\n\n（上一步工具「${lastTool.name}」可能没有完成：先确认外部状态再继续，不要重复执行可能产生副作用的操作。）`
}

/**
 * 从 `tool/result` 事件里取回 callId，用于把结果和最近一次工具调用对上。
 *
 * 宿主在不同版本/不同消息构造路径上把 id 放在不同位置：
 * - `message.toolCallId`：0.2.1-rc.5 的 `createToolResultMessage` 写入的位置；
 * - `message.source.callId`：tool 角色的 source 上也带一份；
 * - content 里的 `{ type: 'tool-result', toolCallId }` 分片：老消息形态；
 * - 事件 `data.callId`：更早的直传形态。
 *
 * 依次尝试，取第一个非空字符串；都没有时返回 undefined（调用方按「无法关联」
 * 保守处理，视为已完成）。
 *
 * @param {object|undefined|null} data `tool/result` 事件的 data
 * @returns {string|undefined}
 */
export function extractToolResultId(data) {
  const message = data?.message
  const parts = Array.isArray(message?.content) ? message.content : []
  const part = parts.find((item) => item && item.type === 'tool-result')
  const candidates = [part?.toolCallId, message?.toolCallId, message?.source?.callId, data?.callId]
  return candidates.find((value) => typeof value === 'string' && value !== '')
}

/**
 * 回合终局该做什么：
 * - `reset`：成功回合，清熔断与「人工接管」状态；
 * - `continue`：排定一次自动继续；
 * - `skip`：永久性失败，提示人工处理，不继续；
 * - `none`：不处理。
 * @param {{kind?:string, reason?:{kind?:string, reason?:string}, error?:{code?:string, message?:string}}|undefined|null} reason
 * @param {{autoContinue:boolean, continueOnMaxTokens:boolean, idleWatchdog:boolean}} settings
 */
export function decideTurnAction(reason, settings) {
  const kind = reason?.kind
  if (kind === 'completed') return 'reset'
  if (kind === 'error') {
    if (!settings.autoContinue) return 'none'
    return isPermanentFailure(reason?.error) ? 'skip' : 'continue'
  }
  if (kind === 'max-tokens') return settings.autoContinue && settings.continueOnMaxTokens ? 'continue' : 'none'
  if (kind === 'aborted') {
    // 只有看门狗自己的 hook 取消才继续；用户手动停止（user）、进程关闭等一律不继续。
    const ownWatchdog = reason?.reason?.kind === 'hook' && reason.reason.reason === 'auto-retry: idle watchdog'
    return settings.autoContinue && settings.idleWatchdog && ownWatchdog ? 'continue' : 'none'
  }
  return 'none'
}

/** 与 dsh-llm createUserMessage 产物一致的用户消息。 */
export function buildContinueMessage(text = '继续') {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'auto-retry' },
  }
}

/** 把消息 content（字符串或 parts 数组）展平成纯文本，用于识别自身回显。 */
export function contentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .join('')
}

/**
 * 从持久会话历史倒推「这一段连续异常有多长」。
 *
 * 为什么不能数自己排入的续行消息：error 收尾时步骤在领取消息之前就失败，
 * 续行消息可能根本不落盘，数消息会永远得到 0 → 无限续行。
 * 数「会被接手的 turn/end」在 error 与 max-tokens 两种场景都成立；
 * 遇到 completed / blocked 归零。读的是持久日志，插件重载 / 宿主重启后仍有效。
 *
 * @param {{seq?:number, eventAt?:Function}|undefined} session
 * @param {(reason:object)=>boolean} isContinuable
 * @returns {number}
 */
export function countRecentFailures(session, isContinuable) {
  if (!session || typeof session.seq !== 'number') return 0
  const floor = Math.max(0, session.seq - HISTORY_SCAN_LIMIT)

  /**
   * 优先用 `snapshotEvents(from, toExclusive)` 一次性取窗口；老宿主只有
   * `eventAt(seq)` 时逐条回退。注意：两者在 DSH 0.2.1-rc.5 的 `dsh-session`
   * 里都被标了 deprecated（官方建议新代码改用订阅/投影）；这里保留读法是因为
   * 插件在 turn/end 时需要同步重建「已经连续失败几次」，目前没有等价的同步替代，
   * 且宿主明确允许既有逻辑暂不迁移。
   */
  let events
  try {
    if (typeof session.snapshotEvents === 'function') {
      events = session.snapshotEvents(floor, session.seq)
    } else if (typeof session.eventAt === 'function') {
      events = []
      for (let seq = floor; seq < session.seq; seq += 1) events.push(session.eventAt(seq))
    } else {
      return 0
    }
  } catch {
    return 0
  }
  if (!Array.isArray(events)) return 0

  /**
   * DSH 0.3 keeps a Turn's first max-tokens end reason sticky after an
   * in-turn steer. A later assistant/message in the same turn can finish with
   * stop, which is durable evidence that the truncation was recovered. Treat
   * that boundary as successful when rebuilding a streak after reload.
   */
  function stickyMaxTokensWasRecovered(endIndex, turn) {
    if (typeof turn !== 'number') return false
    for (let index = endIndex - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'turn/start' && event.data?.turn !== turn) break
      if (event?.type !== 'assistant/message' || event.data?.turn !== turn) continue
      const stream = event.data.stream
      if (!Array.isArray(stream)) return false
      for (let recordIndex = stream.length - 1; recordIndex >= 0; recordIndex -= 1) {
        const record = stream[recordIndex]
        if (record?.type === 'chunk' && record.chunk?.type === 'finish') {
          return record.chunk.reason?.kind === 'stop'
        }
      }
      return false
    }
    return false
  }

  let count = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!event || typeof event !== 'object') continue
    // 人工介入开启新的一段工作；自动继续使用 auto-retry 来源，不会误清零。
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') return count
    if (event.type !== 'turn/end') continue
    const reason = event.data?.reason
    const kind = reason?.kind
    if (kind === 'max-tokens' && stickyMaxTokensWasRecovered(index, event.data?.turn)) return count
    if (kind === 'completed' || kind === 'blocked') return count
    if (isContinuable(reason)) count += 1
  }
  return count
}

/**
 * 为一个 provider 集合生成 `settings.mutate()` 的 ops。
 *
 * 每个 provider 一条 `set`，路径固定 `['providers', <name>, 'retryPolicy']`；
 * `value` 是预设的**深拷贝**（structuredClone），既避免 settings 层与 PRESETS
 * 共享引用，也避免多条 op 之间共享同一个 backoff 对象。
 *
 * @param {Record<string, unknown>|null|undefined} providers `llm-pi-ai` 的 providers 映射
 * @param {string} patience 档位（非法值归一到 normal）
 * @returns {Array<{ op: 'set', path: string[], value: object }>}
 */
export function buildOps(providers, patience) {
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return []
  return buildOpsForNames(Object.keys(providers), patience)
}

/**
 * 为指定的 provider 名生成 `settings.mutate()` 的 ops（深拷贝策略）。
 * @param {readonly string[]} names provider 名
 * @param {string} patience 档位
 * @returns {Array<{ op: 'set', path: string[], value: object }>}
 */
export function buildOpsForNames(names, patience) {
  if (!Array.isArray(names)) return []
  const policy = PRESETS[normalizePatience(patience)]
  return names.map((providerName) => ({
    op: 'set',
    path: ['providers', providerName, 'retryPolicy'],
    value: structuredClone(policy),
  }))
}

/**
 * 插件入口。
 *
 * @param {object} ctx Cordis 上下文（Host 平面）。
 * @param {object} config 本条目 config；`patience` 是 volatile 引用。
 * @returns {Promise<void>} 启动期首次安装检查完成时 settle（永不 reject）。
 */
export function apply(ctx, config) {
  /** 首次安装/补缺检查的 promise：settings 子级启动后才有意义，供测试 await。 */
  let firstInstall = Promise.resolve()
  let firstInstallRunning = false
  // 启动时读一次服务：settings 缺席是正常情况；宿主 registry 抛错则只 warn。
  void getSettings()

  /** 任何异常都只 warn，绝不上抛 —— 插件加载失败的代价远大于少写一次设置。 */
  function warn(message, error) {
    try {
      const detail = error === undefined ? '' : ` (${String(error?.message ?? error)})`
      ctx?.logger?.warn?.(`auto-retry: ${message}${detail}`)
    } catch {
      /* logger 本身异常也不管 */
    }
  }

  /** 读 settings 服务；缺席或读取抛错都返回 undefined（静默跳过）。 */
  function getSettings() {
    try {
      return typeof ctx?.get === 'function' ? ctx.get('settings') : undefined
    } catch (error) {
      warn('settings service unavailable', error)
      return undefined
    }
  }

  /**
   * 读取当前 HMR execution scope。DSH 0.2.2-rc.5 没有公开的 ALS exit API；
   * `Hmr.executing` 是 TS private、但运行时实例字段。guard 住形状，未来宿主改动时
   * 不会因探测失败而让插件加载失败。
   */
  function hmrExecution() {
    try {
      const hmr = typeof ctx?.get === 'function' ? ctx.get('hmr') : undefined
      const execution = hmr === undefined ? undefined : Reflect.get(hmr, 'executing')
      return execution && typeof execution.getStore === 'function' && typeof execution.exit === 'function'
        ? execution
        : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 在当前任务继承的 HMR AsyncLocalStorage 外运行 operation。
   * 普通启动时 ALS store 为空，exit 语义不变；HMR 中 timer 必须在创建 timer
   * 时 exit，这样回调异步执行时也不会继承 transaction 标记。
   */
  function outsideHmrTransaction(operation) {
    const execution = hmrExecution()
    return execution === undefined ? operation() : execution.exit(operation)
  }

  /** 当前调用栈是否正在 HMR 的 exclusive transaction 中。 */
  function inHmrTransaction() {
    return hmrExecution()?.getStore() === true
  }

  /**
   * 从同一份 settings 快照读取所有目标命名空间及其 revision。尚未挂载的命名空间
   * 可以缺席；读取整份快照失败则不写入，否则档位应用可能误报部分成功。
   */
  function readPolicySettings(settings) {
    try {
      const rows = settings.describe()
      if (!Array.isArray(rows)) throw new Error('invalid settings descriptor list')
      const piAi = rows.find((row) => row?.ns === LLM_NS)
      const singleProviders = SINGLE_PROVIDER_NAMESPACES
        .map((ns) => rows.find((row) => row?.ns === ns))
        .filter(Boolean)
      const providers = piAi?.value?.providers
      if (piAi && (!providers || typeof providers !== 'object' || Array.isArray(providers))) {
        throw new Error('invalid llm-pi-ai.providers descriptor')
      }
      return { providers, revision: piAi?.revision, singleProviders }
    } catch (error) {
      warn('settings.describe() failed', error)
      return undefined
    }
  }

  /**
   * 把一档耐心写进 `llm-pi-ai` 的每个 provider 和 DeepSeek 的独立路由。
   *
   * 依赖 configEditor：settings.describe() / settings.mutate() 都只在它可用时工作。
   * 任何失败只警告（例如用户手工在 profile 补丁里写了更高优先级的 retryPolicy，
   * mutate 会被拒绝 —— 这是正常的，尊重手工配置，不重试）。
   */
  async function applyPatience(patience) {
    const settings = getSettings()
    if (!settings) return false

    const snapshot = readPolicySettings(settings)
    if (!snapshot) return false
    const { providers, revision, singleProviders } = snapshot
    let attempted = false
    let allSucceeded = true

    if (providers) {
      const names = Object.keys(providers)
      if (names.length > 0) {
        attempted = true
        try {
          await settings.mutate(LLM_NS, buildOps(providers, patience), revision)
        } catch (error) {
          allSucceeded = false
          warn('failed to write llm-pi-ai.retryPolicy', error)
        }
      }
    }

    for (const target of singleProviders) {
      attempted = true
      try {
        await settings.mutate(target.ns, [
          { op: 'set', path: ['retryPolicy'], value: structuredClone(PRESETS[normalizePatience(patience)]) },
        ], target.revision)
      } catch (error) {
        allSucceeded = false
        warn(`failed to write ${target.ns}.retryPolicy`, error)
      }
    }

    const applied = attempted && allSucceeded
    if (applied) {
      try {
        ctx?.logger?.info?.(`auto-retry: patience="${patience}" applied`)
      } catch {
        /* 日志失败不影响结果 */
      }
    }
    return applied
  }

  /** 只给还没有 retryPolicy 的 provider 补默认策略，绝不覆盖手工配置。 */
  async function applyMissingPolicies(patience) {
    const settings = getSettings()
    if (!settings) return false
    const snapshot = readPolicySettings(settings)
    if (!snapshot) return false
    const { providers, revision, singleProviders } = snapshot
    let applied = false

    if (providers) {
      const missing = Object.keys(providers).filter((providerName) => {
        const provider = providers[providerName]
        return !provider || typeof provider !== 'object' || provider.retryPolicy === undefined
      })
      if (missing.length > 0) {
        try {
          await settings.mutate(LLM_NS, buildOpsForNames(missing, patience), revision)
          applied = true
        } catch (error) {
          warn('failed to write llm-pi-ai.retryPolicy', error)
        }
      }
    }

    for (const target of singleProviders) {
      if (target.value !== undefined && target.value.retryPolicy !== undefined) continue
      try {
        await settings.mutate(target.ns, [
          { op: 'set', path: ['retryPolicy'], value: structuredClone(PRESETS[normalizePatience(patience)]) },
        ], target.revision)
        applied = true
      } catch (error) {
        warn(`failed to write ${target.ns}.retryPolicy`, error)
      }
    }

    if (applied) {
      try {
        ctx?.logger?.info?.(`auto-retry: patience="${patience}" applied to missing namespaces`)
      } catch {
        /* ignore */
      }
    }
    return applied
  }

  /**
   * 补缺策略：启动时、以及每次设置文档变化后，给还没有 retryPolicy 的
   * provider / 命名空间补当前档位，已有自定义策略的一律不动。
   *
   * 必须在 settings 就绪且至少一个目标路由已激活之后才能写：
   * 实测插件 apply 时 settings 还没挂载，settings 挂载后 llm-pi-ai 也可能还要
   * 几十/几百毫秒才出现在 describe() 里，所以这里允许被重复调用。
   */
  async function maybeFirstInstall() {
    if (firstInstallRunning) return
    const settings = getSettings()
    if (!settings) return

    // describe() 在宿主侧可能同步 emit `settings/document-updated`，监听器会
    // 再调本函数；先占位防止重入时重复写 retryPolicy。
    firstInstallRunning = true
    try {
      const snapshot = readPolicySettings(settings)
      if (!snapshot) return
      const { providers, singleProviders } = snapshot
      if (!providers && singleProviders.length === 0) return

      await applyMissingPolicies(readPatience(config))
    } finally {
      firstInstallRunning = false
      if (missingCheckRequested) {
        missingCheckRequested = false
        scheduleMissingPolicyCheck()
      }
    }
  }

  /** 待执行的补缺检查；settings 事件里不能直接写，必须延后到独立任务。 */
  let missingCheckTimer
  let missingCheckRequested = false
  function scheduleMissingPolicyCheck() {
    // describe() 可在检查期间同步发事件。记脏并在本轮结束后再检查一次，
    // 尤其保证 revision 冲突后不会丢失这次变更通知。
    if (firstInstallRunning) {
      missingCheckRequested = true
      return
    }
    if (missingCheckTimer !== undefined) return
    const timer = outsideHmrTransaction(() => setTimeout(() => {
      missingCheckTimer = undefined
      void maybeFirstInstall()
    }, 50))
    if (typeof timer.unref === 'function') timer.unref()
    missingCheckTimer = timer
  }

  /**
   * 注册可选 settings 子级。
   *
   * - `configure({ auto: false })`：本插件自带面板，关掉按 schema 自动生成的表单；
   *   策略挂在插件 fiber 上（settings 迟到/被替换时会重新采纳）。
   * - `settings/document-updated`：设置保存/配置重载后，只补缺少策略的 provider，保留已有自定义策略。
   *   该事件是全应用广播，必须按 ns 过滤。
   *
   * 子级里的 effect 回调可能被多次执行（服务替换），所以每个回调内部也各自兜底。
   */
  try {
    ctx.inject(['settings'], (settingsCtx) => {
      try {
        settingsCtx.effect(() => {
          try {
            const settings = settingsCtx.settings ?? getSettings()
            return settings?.configure?.({ auto: false }, ctx.fiber)
          } catch (error) {
            warn('settings.configure() failed', error)
            return undefined
          }
        })
      } catch (error) {
        warn('settings effect registration failed', error)
      }

      try {
        settingsCtx.effect(() => {
          try {
            const off = settingsCtx.on('settings/document-updated', () => {
              // 面板保存时的 provider 写入由浏览器侧直接调 llm-pi-ai 的表单完成；
              // Host 这里绝不能在事件里再 mutate（那发生在 settings 的 HMR 事务内，
              // 必然报 "HMR transactions cannot be nested"）。
              // 因此只排一个延后检查：有新 provider 缺策略时，在事务外补上。
              scheduleMissingPolicyCheck()
            })
            return () => {
              off?.()
              if (missingCheckTimer !== undefined) {
                clearTimeout(missingCheckTimer)
                missingCheckTimer = undefined
              }
            }
          } catch (error) {
            warn('settings listener registration failed', error)
            return undefined
          }
        })
      } catch (error) {
        warn('settings listener effect registration failed', error)
      }

      // 首次安装便利必须在这里做：apply 本身早于 settings 服务就绪，
      // 在 apply 末尾直接调用会拿到 undefined 并静默跳过（已实测）。
      // 再补几个定时器：settings 就绪 ≠ llm-pi-ai 已出现在 describe() 里。
      // HMR reload 会在 runExclusive transaction 内启动本插件。若此时 apply
      // 等待 configEditor.edit，edit 会排在当前 transaction 后，而当前 transaction
      // 又在等 apply，形成等待环。将补缺检查排到脱离 HMR ALS 的 timer 中。
      if (inHmrTransaction()) {
        firstInstall = Promise.resolve()
        scheduleMissingPolicyCheck()
      } else {
        firstInstall = maybeFirstInstall()
      }
      for (const ms of [300, 1000, 3000]) {
        const timer = outsideHmrTransaction(() => setTimeout(() => { void maybeFirstInstall() }, ms))
        if (typeof timer.unref === 'function') timer.unref()
      }
    })
  } catch (error) {
    warn('ctx.inject([\'settings\']) failed', error)
  }

  /* ---------------- 更新检查（只读 GitHub tags，不下载、不安装） ---------------- */
  /** 正在运行的代码版本：apply 时读一次，插件重载会重新读。 */
  let runningVersion = ''
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    runningVersion = typeof manifest?.version === 'string' ? manifest.version : ''
  } catch {
    runningVersion = ''
  }
  const versionState = { checkedAt: 0, latest: null, source: null, error: null }
  let versionInflight = null

  function versionPayload(checked) {
    return {
      ok: true,
      current: runningVersion,
      latest: versionState.latest,
      checked,
      source: versionState.source,
      error: versionState.error,
      updateAvailable: updateAvailable(runningVersion, versionState.latest),
    }
  }

  async function fetchText(url, accept) {
    const response = await fetch(url, {
      headers: { accept, 'user-agent': `dsh-auto-retry/${runningVersion || 'unknown'}` },
      signal: AbortSignal.timeout(UPDATE_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.text()
  }

  /** 6 小时缓存；失败后 30 分钟再试。查询进行中复用同一个 promise。 */
  async function checkVersion() {
    const ttl = versionState.error === null ? VERSION_TTL_MS : VERSION_RETRY_MS
    if (isFresh(versionState.checkedAt, Date.now(), ttl)) return versionPayload(true)
    if (versionInflight !== null) return versionInflight
    versionInflight = (async () => {
      try {
        const text = await fetchText(UPDATE_TAGS_API, 'application/vnd.github+json')
        const names = JSON.parse(text).map((item) => item?.name)
        versionState.checkedAt = Date.now()
        versionState.latest = pickLatest(names)
        versionState.source = 'api'
        versionState.error = null
      } catch (apiError) {
        try {
          const xml = await fetchText(UPDATE_TAGS_ATOM, 'application/atom+xml')
          versionState.checkedAt = Date.now()
          versionState.latest = pickLatestFromAtom(xml)
          versionState.source = 'atom'
          versionState.error = null
        } catch (atomError) {
          versionState.checkedAt = Date.now()
          versionState.latest = null
          versionState.source = null
          versionState.error = 'check-failed'
          warn('version check failed', atomError)
        }
      } finally {
        versionInflight = null
      }
      return versionPayload(true)
    })()
    return versionInflight
  }

  /**
   * 面板保存后的应用入口。
   *
   * 为什么不让 Host 在 `settings/document-updated` 里直接写：那个事件发生在
   * settings 自己的 HMR 事务内部，再 mutate 另一个条目会报
   * "HMR transactions cannot be nested"（实测）。浏览器保存完自己的档位后
   * POST 这个路由，处理函数是全新的 HTTP 请求任务，不在事务上下文里。
   *
   * 路由是 `/api/...` 下的 exact 路由，认证由 WebServer 的 `auth: 'required'`
   * 在 handler 前执行，统一走 Host/Origin 与 Peer 准入。
   */
  try {
    ctx.inject(['webServer', 'connection'], (serverCtx) => {
      const sendJson = (res, status, payload) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(payload))
      }
      const rejectNonOwner = (res, peer) => {
        if (peer === undefined || peer === null) {
          sendJson(res, 401, { ok: false, code: 'unauthorized' })
          return true
        }
        if (peer.principal?.kind !== 'owner') {
          sendJson(res, 403, { ok: false, code: 'forbidden' })
          return true
        }
        return false
      }
      serverCtx.effect(() => {
        const off = serverCtx.webServer.register({
          kind: 'exact',
          path: '/api/auto-retry/apply',
          auth: 'required',
          handler: async (req, res, peer) => {
            if (rejectNonOwner(res, peer)) return
            if (req.method !== 'POST') {
              res.statusCode = 405
              res.setHeader('allow', 'POST')
              res.end()
              return
            }
            const patience = readPatience(config)
            const applied = await applyPatience(patience)
            sendJson(res, applied ? 200 : 500, { ok: applied, patience })
          },
        })
        const offCatalog = serverCtx.webServer.register({
          kind: 'exact',
          path: '/api/auto-retry/catalog',
          auth: 'required',
          handler: async (req, res, peer) => {
            if (rejectNonOwner(res, peer)) return
            if (req.method !== 'GET') {
              res.statusCode = 405
              res.setHeader('allow', 'GET')
              res.end()
              return
            }
            try {
              const modelController = ctx.get?.('modelController')
              const catalog = typeof modelController?.catalog === 'function'
                ? await modelController.catalog()
                : await ctx.get?.('sessionController')?.modelCatalog?.()
              if (!catalog || !Array.isArray(catalog.groups)) {
                sendJson(res, 503, { ok: false, error: 'model catalog unavailable' })
                return
              }
              sendJson(res, 200, {
                ok: true,
                groups: catalog.groups,
                failures: catalog.failures ?? [],
                default: catalog.default,
              })
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
            }
          },
        })
        const offVersion = serverCtx.webServer.register({
          kind: 'exact',
          path: '/api/auto-retry/version',
          auth: 'required',
          handler: async (req, res, peer) => {
            if (rejectNonOwner(res, peer)) return
            if (req.method !== 'GET') {
              res.statusCode = 405
              res.setHeader('allow', 'GET')
              res.end()
              return
            }
            const url = new URL(req.url ?? '/', 'http://127.0.0.1')
            const check = url.searchParams.get('check') === '1'
            try {
              sendJson(res, 200, check ? await checkVersion() : versionPayload(false))
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
            }
          },
        })
        return () => {
          off()
          offCatalog()
          offVersion()
        }
      }, 'auto-retry: apply route')
    })
  } catch (error) {
    warn('ctx.inject([\'webServer\', \'connection\']) failed', error)
  }

  /* ---------------- 断线后自动继续 + 卡住检测 ---------------- */
  const pendingContinues = new Map()
  const continueStreaks = new Map()
  const stoppedSessions = new Set()
  const lastAutoMessage = new Map()
  const watchdogTimers = new Map()
  /** 每个会话最后一次工具调用（幂等护栏用）：{ name, callId, result }。 */
  const lastTools = new Map()
  /** 当前回合的信号：是否有压缩检查点 / assistant 输出 / 工具调用。 */
  const turnSignals = new Map()
  /** 最近一次 finish 分片的 reason.kind（agent.id → kind）。 */
  const finishKinds = new Map()
  /** 单轮内已续写次数（agent.id → { turn, attempts }）。 */
  const inTurnAttempts = new Map()
  /** 当前连续失败段里已经切过几个备用模型。 */
  const failoverIndex = new Map()
  /** 当前会话正在使用的备用模型 key（provider/model）。 */
  const currentFallback = new Map()
  /** 路由健康表：key → { openUntil, updatedAt }。失败一次即冷却。 */
  const routeHealth = new Map()
  const COLD_SCAN_LIMIT = 5
  const COLD_SCAN_FRESH_MS = 10 * 60 * 1000

  function clearTurnState(sessionId) {
    turnSignals.delete(sessionId)
    finishKinds.delete(sessionId)
    inTurnAttempts.delete(sessionId)
  }

  function isSubagentAgent(agent) {
    return agent?.session?.header?.origin === 'subagent'
  }

  function mainAgentOf(agents, sessionId) {
    try {
      const agent = agents.get(sessionId)
      return agent && !isSubagentAgent(agent) ? agent : undefined
    } catch {
      return undefined
    }
  }

  function clearPendingContinue(sessionId) {
    const timer = pendingContinues.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    pendingContinues.delete(sessionId)
  }

  function disarmWatchdog(sessionId) {
    const timer = watchdogTimers.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    watchdogTimers.delete(sessionId)
  }

  /** 布防「无活动」看门狗：超时取消当前请求（hook），让 turn/end 走自动继续。 */
  function armWatchdog(agents, sessionId) {
    const settings = readSettings(config)
    if (!settings.idleWatchdog || !getSettings()) {
      disarmWatchdog(sessionId)
      return
    }
    const agent = mainAgentOf(agents, sessionId)
    if (!agent || agent.status !== 'running') {
      disarmWatchdog(sessionId)
      return
    }
    disarmWatchdog(sessionId)
    const timer = setTimeout(() => {
      watchdogTimers.delete(sessionId)
      try {
        const live = mainAgentOf(agents, sessionId)
        if (!live || live.status !== 'running') return
        const timeoutSec = readSettings(config).idleTimeoutSec
        ctx?.logger?.warn?.(
          `auto-retry: idle watchdog cancels ${String(sessionId).slice(0, 8)} after ${timeoutSec}s without activity`,
        )
        live.cancel({ kind: 'hook', reason: 'auto-retry: idle watchdog' }, { keepInbox: true })
      } catch (error) {
        warn('idle watchdog cancel failed', error)
      }
    }, settings.idleTimeoutSec * 1000)
    if (typeof timer.unref === 'function') timer.unref()
    watchdogTimers.set(sessionId, timer)
  }

  function syncWatchdogs(agents) {
    try {
      for (const agent of agents.list()) {
        if (!agent || isSubagentAgent(agent)) continue
        if (agent.status === 'running') armWatchdog(agents, agent.id)
        else disarmWatchdog(agent.id)
      }
    } catch (error) {
      warn('watchdog sync failed', error)
    }
  }

  /**
   * 启动时扫一遍持久化的「冷会话」：宿主被强杀/重启后，上一轮可能停在
   * error 或没有 turn/end。通过 sessionController.list/resolveAgent 把它们
   * 唤醒并排定一次继续。
   *
   * 事件读取入口随宿主版本漂移（按「有哪个用哪个」探测）：
   *   - DSH ≤ 0.2.1：`sessionController.inspect(sessionId)` → `{ events }`；
   *   - DSH ≥ 0.2.2：`inspect` 已移除，改读 `sessionQuery.readSession(sessionId)`
   *     （不激活 Agent、回放校验整条日志）。冷读会为中断回合补一条
   *     `turn/end{reason.kind:'interrupted'}`，与「没有 turn/end」等价处理。
   */
  async function recoverInterruptedSessions(agents, isDisposed = () => false) {
    if (isDisposed()) return
    const settings = readSettings(config)
    if (!settings.scanOnBoot || !getSettings()) return
    const controller = ctx.get?.('sessionController')
    const query = ctx.get?.('sessionQuery')
    const readEvents = typeof controller?.inspect === 'function'
      ? async (sessionId) => (await controller.inspect(sessionId))?.events
      : typeof query?.readSession === 'function'
        ? async (sessionId) => (await query.readSession(sessionId))?.events
        : undefined
    if (
      !controller ||
      typeof controller.list !== 'function' ||
      readEvents === undefined ||
      typeof controller.resolveAgent !== 'function'
    ) {
      return
    }

    let items = []
    try {
      const listed = await controller.list({})
      items = Array.isArray(listed?.items) ? listed.items : []
    } catch (error) {
      warn('boot scan list failed', error)
      return
    }

    const now = Date.now()
    let checked = 0
    for (const item of items) {
      if (isDisposed()) return
      if (checked >= COLD_SCAN_LIMIT) break
      const sessionId = item?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') continue
      const existingAgent = agents.get(sessionId)
      if (existingAgent?.status === 'running') continue
      if (item.running === true || item.origin === 'subagent') continue
      const updatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : 0
      if (updatedAt === 0 || updatedAt < now - COLD_SCAN_FRESH_MS) continue
      checked += 1

      let events
      try {
        events = await readEvents(sessionId)
      } catch {
        continue
      }
      if (isDisposed()) return
      if (!Array.isArray(events) || events.length === 0) continue

      let lastEnd = -1
      let lastStart = -1
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const type = events[i]?.type
        if (type === 'turn/end' && lastEnd < 0) lastEnd = i
        if (type === 'turn/start' && lastStart < 0) lastStart = i
        if (lastEnd >= 0 && lastStart >= 0) break
      }
      const openTurn = lastStart > lastEnd
      const lastReason = lastEnd >= 0 ? events[lastEnd].data?.reason : undefined
      const interrupted = openTurn || lastReason?.kind === 'interrupted'
      // When the official resume service is mounted, it owns Sessions whose
      // previous Turn was interrupted by a Host stop. Keep this plugin's cold
      // scan for terminal model errors, which the official service forgets.
      if (interrupted && ctx.get?.('sessionAutoResume') !== undefined) continue
      let failure
      if (interrupted) {
        failure = { kind: 'interrupted', code: 'INTERRUPTED' }
      } else if (lastEnd >= 0) {
        if (lastReason?.kind !== 'error' || isPermanentFailure(lastReason.error)) continue
        failure = { kind: 'error', ...(lastReason.error ?? {}) }
      } else {
        continue
      }

      if (!interrupted) {
        const later = events.slice(lastEnd + 1)
        if (later.some((event) => event?.type === 'turn/start' || event?.type === 'user/message')) continue
      }

      let resolved
      try {
        resolved = existingAgent === undefined
          ? await controller.resolveAgent(sessionId)
          : { agent: existingAgent }
      } catch {
        continue
      }
      if (isDisposed()) return
      const agent = resolved?.agent ?? agents.get(sessionId)
      if (!agent || agent.status !== 'idle' || isSubagentAgent(agent)) continue
      if (!agents.get(sessionId)) continue

      const history = countRecentFailures(
        agent.session,
        (candidate) => decideTurnAction(candidate, readSettings(config)) === 'continue',
      )
      continueStreaks.set(sessionId, Math.max(0, history - 1))
      scheduleContinue(agents, sessionId, interrupted ? 'boot-interrupted' : failure.code ?? 'boot-error', failure)
      ctx?.logger?.info?.(
        `auto-retry: boot scan recovered ${String(sessionId).slice(0, 8)} (${failure.code ?? failure.kind})`,
      )
    }
  }

  function onToolCall(sessionId, data) {
    lastTools.set(sessionId, {
      name: typeof data?.name === 'string' ? data.name : 'tool',
      callId: typeof data?.callId === 'string' ? data.callId : undefined,
      result: false,
    })
  }

  function onToolResult(sessionId, data) {
    const state = lastTools.get(sessionId)
    if (!state) return
    const resultId = extractToolResultId(data)
    // 只认与最近一次调用匹配的结果；无法关联时保守地视为已完成。
    if (state.callId !== undefined && resultId !== undefined && resultId !== state.callId) return
    state.result = true
  }

  /** 切到下一个健康备用模型；返回是否真的切了。只在 turn/end 的 error 路径调用。 */
  function applyFailover(agents, sessionId, settings) {
    if (!settings.failover) return false
    const candidates = parseFallbacks(settings.fallbacks)
    if (candidates.length === 0) return false
    const agent = mainAgentOf(agents, sessionId)
    if (!agent) return false

    // 选型入口随宿主版本漂移，按「新 → 旧」探测，两种都不能用才放弃：
    //   - DSH ≥ 0.2.2：`model/selection` 改为会话投影，选型下放到 Agent 自身，
    //     `agent.model.select(selection)`（`AgentModel.select`，会去重后 append）；
    //   - DSH ≤ 0.2.1：`sessionController.agents.selectForNextRequest(agent, selection)`。
    const controller = ctx.get?.('sessionController')?.agents
    const selectViaAgent = typeof agent?.model?.select === 'function'
    const selectViaController = typeof controller?.selectForNextRequest === 'function'
    if (!selectViaAgent && !selectViaController) {
      ctx?.logger?.warn?.(
        'auto-retry: failover unavailable (neither agent.model.select nor sessionController.agents.selectForNextRequest exists)',
      )
      return false
    }

    const now = Date.now()
    // 上一次切到的备用模型又失败了 → 打开它的熔断，冷却期内跳过。
    const previous = currentFallback.get(sessionId)
    if (previous) {
      routeHealth.set(previous, { openUntil: now + settings.healthCooldownSec * 1000, updatedAt: now })
    }

    let index = failoverIndex.get(sessionId) ?? 0
    let candidate
    let candidateKey
    while (index < candidates.length) {
      const next = candidates[index]
      index += 1
      const key = `${next.provider}/${next.model}`
      const state = routeHealth.get(key)
      if (state && state.openUntil > now) continue
      candidate = next
      candidateKey = key
      break
    }
    failoverIndex.set(sessionId, index)
    if (!candidate) return false

    try {
      if (selectViaAgent) agent.model.select(candidate)
      else controller.selectForNextRequest(agent, candidate)
      currentFallback.set(sessionId, candidateKey)
      ctx?.logger?.info?.(
        `auto-retry: failover to ${candidateKey} (${index}/${candidates.length})`,
      )
      return true
    } catch (error) {
      warn('failover switch failed', error)
      return false
    }
  }

  /** 排定一次「继续」：延迟后以用户身份 followup，开新回合。 */
  function scheduleContinue(agents, sessionId, label, failure) {
    const settings = readSettings(config)
    if (!settings.autoContinue || !getSettings()) return
    if (stoppedSessions.has(sessionId)) return
    if (pendingContinues.has(sessionId)) return
    const streak = continueStreaks.get(sessionId) ?? 0
    if (streak >= settings.maxConsecutive) {
      ctx?.logger?.warn?.(
        `auto-retry: ${String(sessionId).slice(0, 8)} hit maxConsecutive=${settings.maxConsecutive}, stop auto-continue`,
      )
      return
    }
    if (!mainAgentOf(agents, sessionId)) return

    const delayMs = continueDelayMs(settings, streak)
    const timer = setTimeout(() => {
      pendingContinues.delete(sessionId)
      try {
        const live = mainAgentOf(agents, sessionId)
        if (!live || live.status !== 'idle') return
        const now = readSettings(config)
        if (!now.autoContinue || stoppedSessions.has(sessionId)) return
        const next = (continueStreaks.get(sessionId) ?? 0) + 1
        if (next > now.maxConsecutive) return
        continueStreaks.set(sessionId, next)
        if (failure?.kind === 'error') applyFailover(agents, sessionId, now)
        const tool = lastTools.get(sessionId)
        const text = applyToolGuard(
          failure?.kind === 'compaction'
            ? COMPACTION_CONTINUE_TEXT
            : fillContinueText(now.continueText, {
                code: failure?.code,
                kind: failure?.kind ?? label,
                attempt: next,
                tool: tool?.name,
              }),
          tool,
        )
        lastAutoMessage.set(sessionId, { text, at: Date.now() })
        live.followup(buildContinueMessage(text))
        ctx?.logger?.info?.(
          `auto-retry: auto-continue ${next}/${now.maxConsecutive} in ${Math.round(delayMs / 1000)}s (${label}) for ${String(sessionId).slice(0, 8)}`,
        )
      } catch (error) {
        warn('auto-continue send failed', error)
      }
    }, delayMs)
    if (typeof timer.unref === 'function') timer.unref()
    pendingContinues.set(sessionId, timer)
  }

  function onHumanMessage(sessionId, data) {
    if (!data || data.source?.kind !== 'user') return
    const text = contentToText(data.content)
    const last = lastAutoMessage.get(sessionId)
    // 自己发出的「继续」也会以 user 身份回显：文本相同 + 8 秒内，忽略。
    if (last && text === last.text && Date.now() - last.at < 8000) return
    const active = pendingContinues.has(sessionId) || (continueStreaks.get(sessionId) ?? 0) > 0
    clearPendingContinue(sessionId)
    continueStreaks.delete(sessionId)
    if (active) stoppedSessions.add(sessionId)
  }

  function resetAfterSuccessfulTurn(sessionId) {
    continueStreaks.delete(sessionId)
    stoppedSessions.delete(sessionId)
    clearPendingContinue(sessionId)
    disarmWatchdog(sessionId)
    lastTools.delete(sessionId)
    failoverIndex.delete(sessionId)
    const fallbackKey = currentFallback.get(sessionId)
    if (fallbackKey) routeHealth.delete(fallbackKey)
    currentFallback.delete(sessionId)
  }

  function onTurnEnd(agents, sessionId, data) {
    const reason = data?.reason
    const signal = turnSignals.get(sessionId)
    const settings = readSettings(config)
    // DSH 0.3 keeps the first max-tokens reason on the Turn even when an
    // in-turn steer subsequently finishes normally. The stream finish is the
    // authoritative result for the last steered step; do not open an extra
    // cross-turn followup after that successful in-turn continuation.
    const inTurn = inTurnAttempts.get(sessionId)
    const lastFinish = finishKinds.get(sessionId)
    const inTurnFinished = reason?.kind === 'max-tokens'
      && inTurn?.attempts > 0
      && lastFinish === 'stop'
    clearTurnState(sessionId)
    if (inTurnFinished) {
      resetAfterSuccessfulTurn(sessionId)
      return
    }

    // 压缩事务把整轮吞了：completed，但只有一个 compact checkpoint，
    // 中间零 assistant 输出、零工具调用。这不是正常完成，补一条续写。
    if (
      reason?.kind === 'completed' &&
      signal?.checkpoint === true &&
      signal.assistant !== true &&
      signal.tool !== true &&
      settings.autoContinue
    ) {
      scheduleContinue(agents, sessionId, 'compaction', { kind: 'compaction', code: 'COMPACTION_STALL' })
      return
    }

    const action = decideTurnAction(reason, settings)
    if (action === 'reset') {
      resetAfterSuccessfulTurn(sessionId)
      return
    }
    if (action === 'skip') {
      clearPendingContinue(sessionId)
      continueStreaks.delete(sessionId)
      stoppedSessions.add(sessionId)
      const code = reason?.error?.code ?? 'permanent'
      ctx?.logger?.warn?.(
        `auto-retry: ${String(sessionId).slice(0, 8)} failed permanently (${code}), auto-continue skipped — manual action required`,
      )
      return
    }
    if (action === 'continue') {
      // 从持久历史恢复「这一段已经连续失败多久」：插件重载 / 宿主重启后
      // 内存计数会归零，但会话日志还在。history 含当前这次失败，
      // 所以折算成「已经发过的继续次数」= history - 1。
      const live = mainAgentOf(agents, sessionId)
      if (live?.session) {
        const history = countRecentFailures(
          live.session,
          (candidate) => decideTurnAction(candidate, settings) === 'continue',
        )
        const priorFromHistory = Math.max(0, history - 1)
        const sent = continueStreaks.get(sessionId) ?? 0
        if (priorFromHistory > sent) continueStreaks.set(sessionId, priorFromHistory)
      }
      const label = reason?.kind === 'aborted' ? 'watchdog' : reason?.error?.code ?? reason?.kind ?? 'turn-end'
      const failure = reason?.error ? { ...reason.error, kind: reason.kind } : { kind: reason?.kind }
      scheduleContinue(agents, sessionId, label, failure)
      return
    }
    if (reason?.kind === 'aborted') {
      // 用户手动停止：清掉待发，并暂停到下一次成功回合。
      clearPendingContinue(sessionId)
      continueStreaks.delete(sessionId)
      stoppedSessions.add(sessionId)
    }
  }

  try {
    ctx.inject(['agents'], (agentsCtx) => {
      const agents = agentsCtx.agents
      if (!agents) return
      // Each injected child gets its own disposal token. Required-service
      // replacement unloads and re-runs this callback; an outer flag would
      // permanently disable cold scans in the replacement child.
      let lifecycleDisposed = false
      const disposers = []
      const listen = (event, handler) => {
        try {
          const off = agentsCtx.on(event, handler)
          if (typeof off === 'function') disposers.push(off)
        } catch (error) {
          warn(`listen ${event} failed`, error)
        }
      }

      listen('session/event', (session, event) => {
        const sessionId = session?.id
        if (!sessionId) return
        if (event?.type === 'turn/start') {
          clearPendingContinue(sessionId)
          lastTools.delete(sessionId)
          clearTurnState(sessionId)
          turnSignals.set(sessionId, { checkpoint: false, assistant: false, tool: false })
        } else if (event?.type === 'user/message') {
          onHumanMessage(sessionId, event.data)
          const source = event.data?.source
          const signal = turnSignals.get(sessionId)
          if (
            signal &&
            (source?.kind === 'compact-checkpoint' ||
              (source?.kind === 'plugin' && source?.plugin === 'compact'))
          ) {
            signal.checkpoint = true
          }
        } else if (event?.type === 'assistant/message') {
          const signal = turnSignals.get(sessionId)
          if (signal) signal.assistant = true
        } else if (event?.type === 'turn/end') {
          onTurnEnd(agents, sessionId, event.data)
        } else if (event?.type === 'tool/call') {
          const signal = turnSignals.get(sessionId)
          if (signal) signal.tool = true
          onToolCall(sessionId, event.data)
        } else if (event?.type === 'tool/result') {
          const signal = turnSignals.get(sessionId)
          if (signal) signal.tool = true
          onToolResult(sessionId, event.data)
        }
        // 任何 durable 事件都是活动信号，重置看门狗倒计时。
        if (watchdogTimers.has(sessionId)) armWatchdog(agents, sessionId)
      })

      listen('agent/status', (payload) => {
        const agent = payload?.agent
        if (!agent || isSubagentAgent(agent)) return
        if (payload.status === 'running') armWatchdog(agents, agent.id)
        else disarmWatchdog(agent.id)
      })

      listen('agent/assistant-stream', (payload) => {
        const agent = payload?.agent
        if (!agent) return
        const frame = payload.frame
        const chunk = frame?.type === 'chunk' ? frame.chunk : undefined
        if (chunk?.type === 'finish' && typeof chunk.reason?.kind === 'string') {
          finishKinds.set(agent.id, chunk.reason.kind)
        }
        if (watchdogTimers.has(agent.id)) armWatchdog(agents, agent.id)
      })

      // max-tokens 同轮续写：turn 真正关闭前 steer 一条消息，让它接着写。
      listen('agent/turn-stopping', (payload) => {
        const agent = payload?.agent
        if (!agent || isSubagentAgent(agent) || payload?.signal?.aborted === true) return
        if (finishKinds.get(agent.id) !== 'max-tokens') return
        const settings = readSettings(config)
        if (!settings.autoContinue || !settings.continueOnMaxTokens || !getSettings()) return
        const previous = inTurnAttempts.get(agent.id)
        const attempts = previous && previous.turn === payload.turn ? previous.attempts : 0
        if (attempts >= IN_TURN_LIMIT) {
          finishKinds.delete(agent.id)
          return
        }
        try {
          const accepted = agent.steer(buildContinueMessage(IN_TURN_CONTINUE_TEXT))
          if (accepted === false) {
            finishKinds.delete(agent.id)
            return
          }
          inTurnAttempts.set(agent.id, { turn: payload.turn, attempts: attempts + 1 })
          finishKinds.delete(agent.id)
          ctx?.logger?.info?.(
            `auto-retry: in-turn continue ${attempts + 1}/${IN_TURN_LIMIT} for ${String(agent.id).slice(0, 8)}`,
          )
        } catch (error) {
          warn('in-turn continue failed', error)
        }
      })

      listen('agent/created', (payload) => {
        const agent = payload?.agent
        if (agent && agent.status === 'running' && !isSubagentAgent(agent)) armWatchdog(agents, agent.id)
      })

      listen('agent/disposed', (payload) => {
        const sessionId = payload?.agent?.id
        if (!sessionId) return
        clearPendingContinue(sessionId)
        disarmWatchdog(sessionId)
        continueStreaks.delete(sessionId)
        stoppedSessions.delete(sessionId)
        lastAutoMessage.delete(sessionId)
        lastTools.delete(sessionId)
        clearTurnState(sessionId)
        failoverIndex.delete(sessionId)
        const fallbackKey = currentFallback.get(sessionId)
        if (fallbackKey) routeHealth.delete(fallbackKey)
        currentFallback.delete(sessionId)
      })

      // 设置变化时重新布防/撤防（看门狗开关与阈值是热的）。
      listen('settings/document-updated', () => syncWatchdogs(agents))

      // 插件加载时已经在跑的回合：按当前配置布防。
      syncWatchdogs(agents)
      // 延后一点做冷会话扫描，等 settings / 会话控制器就绪。
      const bootScanTimer = setTimeout(() => {
        void recoverInterruptedSessions(agents, () => lifecycleDisposed)
      }, readSettings(config).bootScanDelayMs)
      if (typeof bootScanTimer.unref === 'function') bootScanTimer.unref()

      if (typeof agentsCtx.effect === 'function') {
        agentsCtx.effect(() => () => {
          lifecycleDisposed = true
          clearTimeout(bootScanTimer)
          for (const off of disposers) {
            try { off() } catch { /* ignore */ }
          }
          for (const timer of pendingContinues.values()) clearTimeout(timer)
          for (const timer of watchdogTimers.values()) clearTimeout(timer)
          pendingContinues.clear()
          watchdogTimers.clear()
        }, 'auto-retry: auto-continue lifecycle')
      }
    })
  } catch (error) {
    warn('ctx.inject([\'agents\']) failed', error)
  }

  // 返回启动检查的 promise：settings 已就绪时（测试/进程内宿主）可 await；
  // 异步就绪时 apply 早已返回，检查在 settings 子级里继续跑。
  return firstInstall
}
