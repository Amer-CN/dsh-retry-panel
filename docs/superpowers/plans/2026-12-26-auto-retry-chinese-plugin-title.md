# 自动重试插件中文展示标题实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在本机 DSH「我的 / 已安装」列表中将自动重试显示为“断线重试”，而安装标识仍为 `@amer994/dsh-auto-retry`。

**Architecture:** 按 DSH `0.4.0-alpha.2` 包展示 metadata 约定增加 `locale/en.json` 与 `locale/zh.json`，在包的 `exports` / `files` 公开它们。先在隔离 worktree 验证，再只将本地提交 fast-forward 到实际 `link:` 目标；不发布、不改 profile。

**Tech Stack:** Node ESM、JSON locale metadata、Node `node:test`、DSH app-boot Plugin Metadata reader。

**Spec:** `docs/superpowers/specs/2026-12-26-auto-retry-chinese-plugin-title-design.md`

## Global Constraints

- 包名保持 `@amer994/dsh-auto-retry`；Loader entry 保持 `auto-retry`；版本保持 `0.6.11`。
- 不发布 npm、GitHub Release 或 tag；不更新个人集合或旧兼容索引。
- 不修改 profile 的依赖 / bundle、其它插件或 DSH 配置。
- canonical `dsh-auto-retry/icon.svg` 有既有未提交修改，禁止覆盖、stash、重置或顺手修正。
- 所有工作先在现有隔离工作树 `dsh-auto-retry/.worktrees/dsh-040-compat` 完成并通过测试，再按 exact-path 快进 canonical；不得 push。

## Review Focus

- 当前语言为中文时，app-boot 是否读到 `locale/zh.json` 的 `meta.title`，而不是回退到 scoped package name。
- 英文 locale 是否完整存在，避免其他语言继续显示包名或中文描述。
- `package.json` 的 exports 与 `files` 是否都包含 locale，使 DSH resolver 和发布包都能访问资源。
- profile 使用依赖别名 `dsh-auto-retry`、Loader package specifier 使用 `@amer994/dsh-auto-retry` 时，metadata lookup 是否仍解析到同一个 link 目录。
- Plugin Manager 是否持有 metadata 缓存；若界面仍旧，应区分缓存 / 重读时机，不通过切换 profile 或发布新版本绕过。

---

### Task 1: 增加 locale 展示 metadata 与契约测试

**Files:**
- Modify: `package.json`
- Create: `locale/en.json`
- Create: `locale/zh.json`
- Modify: `tests/client.test.mjs`

**Interfaces:**
- Consumes: DSH 0.4 package-root locale contract: each `locale/<lang>.json` has `meta.title` and `meta.description`.
- Produces: `package.json` export `./locale/*.json` targeting `./locale/*.json`; package `files` includes `locale`; Chinese metadata `断线重试` and its description; English metadata `Auto retry` and its description.

- [x] **Step 1: Write a failing metadata contract test**

Add a `node:test` case to `tests/client.test.mjs` named `插件展示 metadata：导出中英文标题` that reads the real manifest and locale files and asserts:
  - `pkg.name === '@amer994/dsh-auto-retry'` and `pkg.version === '0.6.11'`;
  - `pkg.exports['./locale/*.json'] === './locale/*.json'` and `pkg.files` includes `locale`;
  - `locale/zh.json.meta.title === '断线重试'`, with a nonempty `meta.description`;
  - `locale/en.json.meta.title === 'Auto retry'`, with a nonempty `meta.description`.

- [x] **Step 2: Run the target test and observe the expected failure**

Run: `node tests/client.test.mjs`
Expected: the new metadata contract fails because locale files / exports are absent; existing tests are not the cause.

- [x] **Step 3: Add the two locale files and manifest declarations**

Write `meta.title` and concise verified `meta.description` in both locale JSON files. Add `./locale/*.json` to `exports` and `locale` to `files`. Do not change package identity, version, runtime code or existing exports.

- [x] **Step 4: Run the target test and full package suite**

Also ran `npm pack --dry-run --json`; it retained package name/version and listed both `locale/en.json` and `locale/zh.json` in the package's 11-file manifest.

Run: `node tests/client.test.mjs`
Expected: all Client tests pass, including the new display metadata contract.

Run: `npm test`
Expected: 73 server + 5 version + 20 client tests pass; no test is skipped or weakened.

- [ ] **Step 5: Commit the local metadata change without publishing**

Stage only `package.json`, `locale/en.json`, `locale/zh.json`, `tests/client.test.mjs`, `docs/superpowers/specs/2026-12-26-auto-retry-chinese-plugin-title-design.md`, and this plan. Commit the change on the isolated local branch; do not push, tag, release, or change the version.

### Task 2: Integrate the local link target and verify the installed list

**Files:**
- Integrate from the worktree only: the four paths listed in Task 1.
- Protect without changing: canonical `icon.svg`, all profile files and all other package files.

**Interfaces:**
- Consumes: Task 1’s passing package-root metadata contract and complete test suite.
- Produces: local canonical package directory with locale metadata while both profile dependency manifests and bundle selections remain byte-identical.

- [ ] **Step 1: Capture canonical working-tree and profile hashes**

Record the canonical repository HEAD/status and SHA-256 of the pre-existing modified `icon.svg`; record both profiles’ `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` and `cordis.patch.yml` hashes.

- [ ] **Step 2: Inspect the exact worktree diff and test result**

Confirm only the four Task 1 paths changed and that no version, tag, runtime source, dependency or bundle selection changed.

- [ ] **Step 3: Fast-forward canonical locally without pushing**

Verify canonical HEAD equals the worktree’s merge base and the only canonical dirty path is the pre-existing `icon.svg`. Fast-forward only to the validated local commit. Confirm the icon hash and profile hashes are unchanged. Do not push the branch or tag.

- [ ] **Step 4: Re-read package metadata through the running DSH and check the visible row**

Refresh or reopen the Plugin Manager page using the least disruptive UI action. Expected Chinese locale shows `断线重试`; package identity, installed selection and profile dependency are unchanged. If DSH retains stale display metadata, do not toggle or rewrite profile entries without renewed user approval; report the precise supported re-read/restart step instead.

- [ ] **Step 5: Report scope and remaining publication boundary**

State clearly that this fixes the local linked install only. The registry/index copy remains `0.6.11` and does not carry these locale additions; all-user distribution would require a separately authorized versioned release.
