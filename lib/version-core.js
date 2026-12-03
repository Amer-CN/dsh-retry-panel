/**
 * 版本比较与更新检查的纯函数（Host / 测试共用）。
 *
 * 只认 `v?X.Y.Z` 与 `-预发布`；GitHub tags 里混着非版本标签时直接跳过。
 * 比较规则与 semver 一致：数字段逐个比，预发布低于对应正式版，
 * 预发布编号按数值比（rc.2 < rc.10）。
 *
 * @module dsh-auto-retry/version-core
 */

/** 查到结果后的缓存时间。 */
export const VERSION_TTL_MS = 6 * 60 * 60 * 1000
/** 查询失败后的重试间隔。 */
export const VERSION_RETRY_MS = 30 * 60 * 1000

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/

/**
 * 解析版本号。
 * @param {unknown} value
 * @returns {{ core: number[], pre: string[] } | null}
 */
export function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = SEMVER.exec(value.trim())
  if (match === null) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] === undefined ? [] : match[4].split('.'),
  }
}

/** 把解析结果还原成可再次解析的规范写法。 */
function normalize(parsed) {
  const core = parsed.core.join('.')
  return parsed.pre.length === 0 ? core : `${core}-${parsed.pre.join('.')}`
}

/**
 * 比较两个版本；任一非法时返回 0（调用方按「不误报」处理）。
 * @param {unknown} left
 * @param {unknown} right
 * @returns {-1|0|1}
 */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) return 0
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1

  const length = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < length; index += 1) {
    const leftPart = a.pre[index]
    const rightPart = b.pre[index]
    if (leftPart === undefined) return -1
    if (rightPart === undefined) return 1
    if (leftPart === rightPart) continue
    const leftNumeric = /^\d+$/.test(leftPart)
    const rightNumeric = /^\d+$/.test(rightPart)
    if (leftNumeric && rightNumeric) return Number(leftPart) < Number(rightPart) ? -1 : 1
    if (leftNumeric) return -1
    if (rightNumeric) return 1
    return leftPart < rightPart ? -1 : 1
  }
  return 0
}

/**
 * 从标签列表里挑最高版本。默认跳过预发布。
 * @param {unknown} names
 * @param {{ includePrerelease?: boolean }} [options]
 * @returns {string|null}
 */
export function pickLatest(names, options = {}) {
  if (!Array.isArray(names)) return null
  let best = null
  for (const name of names) {
    const parsed = parseVersion(name)
    if (parsed === null) continue
    if (parsed.pre.length > 0 && options.includePrerelease !== true) continue
    const version = normalize(parsed)
    if (best === null || compareVersions(version, best) > 0) best = version
  }
  return best
}

/**
 * 从 GitHub `tags.atom` 里挑最高版本（API 403/网络失败时的兜底）。
 * @param {unknown} xml
 * @returns {string|null}
 */
export function pickLatestFromAtom(xml) {
  if (typeof xml !== 'string') return null
  const titles = Array.from(xml.matchAll(/<title>\s*([^<]+?)\s*<\/title>/g), (match) => match[1])
  return pickLatest(titles)
}

/**
 * 缓存是否仍然新鲜；`checkedAt` 为 0 表示从未查过。
 * @param {number} checkedAt
 * @param {number} now
 * @param {number} [ttl]
 */
export function isFresh(checkedAt, now, ttl = VERSION_TTL_MS) {
  return Number.isFinite(checkedAt) && checkedAt > 0 && now - checkedAt < ttl
}

/**
 * 是否有更新可提示；任一版本非法时不提示。
 * @param {unknown} current
 * @param {unknown} latest
 */
export function updateAvailable(current, latest) {
  if (parseVersion(current) === null || parseVersion(latest) === null) return false
  return compareVersions(latest, current) > 0
}
