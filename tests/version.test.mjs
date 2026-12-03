/**
 * 版本比较与更新检查自测：node tests/version.test.mjs
 *
 * 只测纯函数：版本解析、比较、挑最新、atom 兜底、缓存新鲜度、是否有更新。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  VERSION_RETRY_MS,
  VERSION_TTL_MS,
  compareVersions,
  isFresh,
  parseVersion,
  pickLatest,
  pickLatestFromAtom,
  updateAvailable,
} from '../lib/version-core.js'

test('parseVersion：接受 v 前缀与预发布，拒绝非 semver', () => {
  assert.deepEqual(parseVersion('0.6.7'), { core: [0, 6, 7], pre: [] })
  assert.deepEqual(parseVersion('v0.7.0'), { core: [0, 7, 0], pre: [] })
  assert.deepEqual(parseVersion('0.7.0-rc.1'), { core: [0, 7, 0], pre: ['rc', '1'] })
  assert.equal(parseVersion('0.6'), null)
  assert.equal(parseVersion('v0.6.7.1'), null)
  assert.equal(parseVersion('release-2026'), null)
  assert.equal(parseVersion(''), null)
})

test('compareVersions：正式版、预发布、多位数字与非法输入', () => {
  assert.equal(compareVersions('0.6.7', '0.7.0'), -1)
  assert.equal(compareVersions('0.7.0', '0.7.0'), 0)
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1)
  assert.equal(compareVersions('0.7.0-rc.1', '0.7.0'), -1, '预发布低于正式版')
  assert.equal(compareVersions('0.7.0-rc.2', '0.7.0-rc.10'), -1, '预发布数字按数值比')
  assert.equal(compareVersions('0.7.0-alpha', '0.7.0-beta'), -1)
  assert.equal(compareVersions('bad', '0.7.0'), 0, '非法输入按相等处理，避免误报')
})

test('pickLatest：忽略非 semver 与预发布，返回最高正式版', () => {
  const names = ['v0.6.5', 'v0.6.7', 'nightly', 'v0.7.0-rc.1', '0.6.6']
  assert.equal(pickLatest(names), '0.6.7')
  assert.equal(pickLatest(names, { includePrerelease: true }), '0.7.0-rc.1')
  assert.equal(pickLatest(['nightly']), null)
  assert.equal(pickLatest(undefined), null)
})

test('pickLatestFromAtom：从 tags.atom 里挑出版本号', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry><id>tag:github.com,2008:Repository/1/v0.6.7</id><title>v0.6.7</title></entry>
  <entry><id>tag:github.com,2008:Repository/1/v0.7.0</id><title>v0.7.0</title></entry>
</feed>`
  assert.equal(pickLatestFromAtom(xml), '0.7.0')
  assert.equal(pickLatestFromAtom('<feed></feed>'), null)
  assert.equal(pickLatestFromAtom(undefined), null)
})

test('isFresh / updateAvailable：缓存窗口与更新判断', () => {
  assert.equal(VERSION_TTL_MS, 6 * 60 * 60 * 1000)
  assert.equal(VERSION_RETRY_MS, 30 * 60 * 1000)
  assert.equal(isFresh(1000, 1000 + 60_000), true)
  assert.equal(isFresh(1000, 1000 + VERSION_TTL_MS + 1), false)
  assert.equal(isFresh(0, 1000), false, '从未检查过不算新鲜')
  assert.equal(isFresh(1000, 2000, VERSION_RETRY_MS), true)

  assert.equal(updateAvailable('0.6.7', '0.7.0'), true)
  assert.equal(updateAvailable('0.6.7', '0.6.7'), false)
  assert.equal(updateAvailable('0.6.7', null), false)
  assert.equal(updateAvailable('0.6.7', '0.6.6'), false)
  assert.equal(updateAvailable('', '0.7.0'), false)
})
