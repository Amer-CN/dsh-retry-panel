# DSH 0.4 兼容修复与 Discover 索引 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 修复 dsh-auto-retry 在 DSH 0.4.0-alpha.1 下已确认的真实缺口，发布 0.6.11，并把它加入现有使用统计 Discover 索引。

**Architecture:** 先在隔离工作树用失败测试驱动修改自动重试插件，再用安装版 DSH runtime contract 验证新版 API。自动重试代码提交和 npm/GitHub 发布完成并可匿名回读后，才在使用统计仓库的现有 `plugin-market.json` 中添加固定到代码 commit 的 `@amer994/dsh-auto-retry` 版本，最后单独提交推送索引并验证公开 URL。

**Tech Stack:** Node.js ESM、原生 Node test runner、DSH Cordis Host/Client、PowerShell runtime smoke、GitHub Git source plugin index、npm registry、GitHub CLI。

**Spec:** `docs/superpowers/specs/2026-12-23-dsh-040-compat-and-plugin-market-design.md`

## Global Constraints

- 目标运行时：DSH `0.4.0-alpha.1`；本轮新安装版验证只对该版本作强结论。
- 保留 `engines.dsh: >=0.2.2-rc.2`，不扩大为未经实测的硬版本承诺。
- 自动重试 canonical 仓库的生产文件在隔离工作树中修改；未验证前不触碰当前 desktop `link:` 加载目录。
- Settings 策略写入保持每个 namespace 使用自身 descriptor revision、尊重已有手工 `retryPolicy`、不执行生产 profile 的主动 `/apply` 迁移。
- 新增 `llm-deepseek-account` 只影响缺少策略的正常补缺路径；已有手工策略不覆盖。
- 当前使用统计仓库已有其他任务未跟踪文件；禁止 `git add -A`、`git clean`、`git reset`、`git stash` 或整包复制收束。
- 不修改 DSH 安装包或 profile 配置；不代用户点击 Discover 的 Add index source。
- 用户已授权两个仓库普通提交/推送、`v0.6.11` tag、GitHub Release 和 npm publish；发布前必须通过全部验证，失败即停。
- 用户已选择自有 npm 包名 `@amer994/dsh-auto-retry`；未加作用域的同名包归他人所有。Host specifier 与 Client factory 同步改名，配置 id `auto-retry` 保持不变，不迁移生产 profile；新旧安装别名须用安装版隔离加载验证。

## Review Focus

- 只读 `ready + writable:false`：选项、输入框、保存按钮都应禁用，且不调用 mutate/apply。
- 仅 `llm-deepseek-account` 已挂载：耐心应用不应返回假失败，缺省策略应写入该 namespace。
- 账号与 pi-ai 同时挂载：两个 namespace 都使用各自 revision，后一个冲突不能被误报为全成功。
- 非本插件 hook 取消：`deepseek-account/signed-out` 不应触发自动继续；自身 `auto-retry: idle watchdog` 仍应触发。
- `agent/request-finish` 成功/工具调用/max-tokens 结束：retry fixture 不应因事件迁移而无限重发成功请求；失败仍走官方 retry executor。

---

### Task 1: 修复策略 namespace 覆盖并补回归测试

**Files:**
- Modify: `lib/index.js:127-130,664-776`
- Test: `tests/server.test.mjs`（现有 settings/apply 测试附近）

**Interfaces:**
- Consumes: 现有 `settings.describe()` rows、`settings.mutate(ns, ops, revision)`、`PRESETS`、`buildOps`。
- Produces: `readPolicySettings()` 返回 `piAi`、`deepseek`、`deepseekAccount` descriptors；`applyPatience()` 与 `applyMissingPolicies()` 对三个可选 namespace 使用独立 revision。

- [ ] **Step 1: Write failing tests for account-only and pi+account behavior**
  - 添加测试：仅 `llm-deepseek-account` descriptor 存在时，`/apply`/内部 apply 返回成功且写入 `['retryPolicy']`，不会返回“无目标”失败。
  - 添加测试：pi-ai + account 同时存在时两者都写入，分别携带各自 descriptor revision。
  - 添加测试：account 已有手工 retryPolicy 时缺省补缺不覆盖。
- [ ] **Step 2: Run the focused server tests and verify they fail**
  - Run: `node --test tests/server.test.mjs`
  - Expected: 新增 account-only 测试因当前只识别两个 namespace 失败；现有 67 项仍保持通过。
- [ ] **Step 3: Implement the namespace target map in `lib/index.js`**
  - 保持 `LLM_NS`/`DEEPSEEK_NS` 兼容常量，新增 `DEEPSEEK_ACCOUNT_NS = 'llm-deepseek-account'`。
  - `readPolicySettings()` 同时读取三个 rows；非法已存在 providers descriptor 仍导致整份快照失败。
  - `applyPatience()` 按 `llm-pi-ai`（批量 providers）、`llm-deepseek`、`llm-deepseek-account` 顺序写入；每次使用对应 revision；缺席跳过；任一已尝试写失败则返回 false。
  - `applyMissingPolicies()` 对三个 namespace 做同样的缺省策略检查；已有手工策略不写。
- [ ] **Step 4: Run focused tests and full offline suite**
  - Run: `node --test tests/server.test.mjs` then `npm test`
  - Expected: new account tests pass; total remains green before other tasks.
- [ ] **Step 5: Commit the isolated task**
  ```powershell
  git add lib/index.js tests/server.test.mjs
  git commit -m "fix: apply retry policy to DeepSeek account route"
  ```

### Task 2: 修复只读配置与看门狗误续跑

**Files:**
- Modify: `lib/client.js:394`
- Modify: `lib/index.js:449-461`
- Test: `tests/client.test.mjs:648-660`
- Test: `tests/server.test.mjs:720-736`

**Interfaces:**
- Consumes: `ConfigFormSnapshot.writable`，`decideTurnAction(reason, settings)`。
- Produces: UI `readOnly` 包含 `writable === false`；watchdog 判定精确匹配 `reason.reason === 'auto-retry: idle watchdog'`。

- [ ] **Step 1: Write failing read-only and foreign-hook tests**
  - Client 测试使用 `{ status: 'ready', writable: false, value: READY_VALUE, revision: 1 }`，断言四个档位、输入和保存均 disabled，且 scope mutate/apply 不会被调用。
  - Server 测试断言 `{ kind:'aborted', reason:{kind:'hook', reason:'deepseek-account/signed-out'} }` 为 `none`，而 `{ kind:'aborted', reason:{kind:'hook', reason:'auto-retry: idle watchdog'} }` 在开启 watchdog 时为 `continue`。
- [ ] **Step 2: Run focused tests and verify the new cases fail**
  - Run: `node --test tests/client.test.mjs tests/server.test.mjs`
  - Expected: 当前 ready+writable:false 仍可编辑，任意 hook 仍会 continue。
- [ ] **Step 3: Implement the minimal guards**
  - `readOnly = snapshot === null || snapshot.status !== 'ready' || snapshot.writable === false`；保留旧 fixture 未提供 writable 时的可编辑兼容性。
  - `decideTurnAction()` 只接受自身 watchdog reason 文本；用户停止、外部 hook、进程中断继续返回 none。
- [ ] **Step 4: Run focused tests and full offline suite**
  - Run: `node --test tests/client.test.mjs tests/server.test.mjs` then `npm test`
  - Expected: all new and existing tests pass.
- [ ] **Step 5: Commit the isolated task**
  ```powershell
  git add lib/client.js lib/index.js tests/client.test.mjs tests/server.test.mjs
  git commit -m "fix: respect read-only settings and watchdog reasons"
  ```

### Task 3: 更新 DSH 0.4 runtime fixture、版本和兼容文档

**Files:**
- Modify: `tests/runtime-contract.mjs:35-79,126-152`
- Modify: `package.json:3`
- Modify: `AGENTS.md`（运行版本、测试基线和兼容说明）
- Modify: `README.md`（兼容版本与当前测试说明）

**Interfaces:**
- Consumes: 安装版 `ModelController.catalog()`、`connection:authentication` / `ctx.connection.authentication`、`dsh-llm-retry` 的 `agent/request-finish` payload。
- Produces: `npm run test:runtime` 在 DSH 0.4.0-alpha.1 下通过；manifest version `0.6.11`。

- [ ] **Step 1: Add fixture assertions for the new runtime shape**
  - synthetic catalog context 添加 `get(name)`，对 `auxiliaryModel` 返回 undefined。
  - authentication fixture 使用新版真实关联服务访问方式，不依赖旧点号 key。
  - retry executor mock 接受 `agent/request-finish`，传 `{ config:{provider:'synthetic'}, reason:{kind:'error', failure:{code,...}} }`。
  - 增加成功 stop、tool-calls 和 max-tokens 不触发 retry 的断言；失败仍验证 INVALID_TOOL_ARGUMENTS 的四档行为。
- [ ] **Step 2: Run runtime test to verify the old fixture failure is replaced by intentional assertions**
  - Run: `npm run test:runtime`
  - Expected before fixture update: catalog 500 / old event mismatch；更新后继续到全部 PASS。
- [ ] **Step 3: Update version and docs**
  - Set package version to `0.6.11`。
  - 将 AGENTS/README 的当前运行版本改为 `0.4.0-alpha.1`，明确本轮真实安装版验证；保留旧版本兼容历史和“未对所有旧版本重测”的边界。
- [ ] **Step 4: Run full offline and runtime verification**
  - Run: `npm test`, `npm run test:runtime`, `node --check lib/index.js`, `node --check lib/client.js`, `git diff --check`, `npm pack --dry-run`。
  - Expected: 89 项原测试 + 新增测试全部通过；runtime smoke 全部 PASS；包清单包含 0.6.11。
- [ ] **Step 5: Commit the release-ready code**
  ```powershell
  git add package.json AGENTS.md README.md tests/runtime-contract.mjs
  git commit -m "fix: adapt auto-retry runtime fixtures to dsh 0.4"
  ```

### Task 4: 隔离工作树审查、推送代码、打 tag、发布 npm 和 GitHub Release

**Files:**
- No new source files; operate only on the isolated auto-retry worktree and its remote.

**Interfaces:**
- Consumes: clean isolated `dsh-040-compat` branch, version `0.6.11`, complete test evidence。
- Produces: public code commit SHA, remote `main`, `v0.6.11` tag, npm `@amer994/dsh-auto-retry@0.6.11`, GitHub Release；canonical desktop link remains unchanged until explicit restart/reload verification。

- [ ] **Step 1: Review exact diff and repository state**
  - Run `git diff main...HEAD --stat`, `git diff main...HEAD --check`, `git status --short --branch -uall`。
  - Confirm only intended auto-retry files changed; no `.work` or dependency junction is tracked。
- [ ] **Step 2: Run release gates one final time**
  - Run `npm test`, `npm run test:runtime`, `npm pack --dry-run`。
  - Stop if any gate fails.
- [ ] **Step 3: Push code branch/commit to `main`**
  - Because user explicitly authorized ordinary push, push the release-ready commit to `origin/main` after inspecting remote head.
  - Capture the full 40-character release code SHA for the market index.
- [ ] **Step 4: Publish npm and GitHub release**
  - Run `npm publish` from the release-ready worktree only after `npm pack --dry-run` and version check.
  - Create annotated tag `v0.6.11`, push it, then create GitHub Release `v0.6.11` with notes that state DSH 0.4 compatibility fixes and tests.
  - If npm or GitHub authentication/transport fails, do not fabricate success; keep the exact error and continue only with independent index preparation if safe.
- [ ] **Step 5: Verify public code release**
  - Read GitHub `main`/tag manifest, npm registry metadata, and release page; verify version 0.6.11 and the same release code SHA.

### Task 5: 更新共享 Discover 索引并验证公开入口

**Files:**
- Modify: `F:\AIXM\DSH-Plugins\token-usage-stats\dsh-usage-stats\plugin-market.json` (only add `@amer994/dsh-auto-retry`; preserve all existing content)
- Optionally Modify: `F:\AIXM\DSH-Plugins\token-usage-stats\dsh-usage-stats\README.md` (only document the existing shared index also contains auto-retry)

**Interfaces:**
- Consumes: public auto-retry release code SHA and manifest `0.6.11`.
- Produces: shared index entry with `format:1`, LocalizedText `en/zh`, Unix-second `publishTimestamp`, complete lowercase Git SHA, matching `engines.dsh`。

- [ ] **Step 1: Add a narrow index fixture/validator check before editing the shared file**
  - Parse current `plugin-market.json` and assert existing `zcode-usage-stats` versions remain intact.
  - Build candidate entry in memory; validate `name`, unique version, exact Git source URL, full SHA, timestamp seconds, `engines.dsh` and localized titles.
- [ ] **Step 2: Write only the new auto-retry entry**
  - Add title `断线重试` / `Auto retry`, description explaining request retry, auto-continue, failover and interrupted-session recovery。
  - Set source to `https://github.com/Amer-CN/dsh-retry-panel.git` and the public release code SHA；do not use the index commit SHA。
  - Add an absolute HTTPS icon URL or omit icon; never reuse usage-stats relative icon.
- [ ] **Step 3: Validate with the installed DSH parser and JSON checks**
  - Run the official market validator or the installed parser in an isolated Node process。
  - Assert no duplicate plugin/version, 40-hex lowercase SHA, second timestamp, compatible engine range and unchanged usage entry。
- [ ] **Step 4: Commit only the shared index change**
  ```powershell
  git -C F:\AIXM\DSH-Plugins\token-usage-stats\dsh-usage-stats add plugin-market.json README.md
  git -C F:\AIXM\DSH-Plugins\token-usage-stats\dsh-usage-stats commit -m "feat: add auto-retry to plugin market index"
  ```
  - Never add unrelated `.work`, images, or existing untracked design files.
- [ ] **Step 5: Push and verify the public index**
  - Push usage-stats `main` after checking its pre-existing untracked files remain untouched。
  - Anonymous HTTP GET the existing index URL and assert HTTP 200, both plugin names, auto-retry `0.6.11`, and its source commit are present.
  - Verify GitHub raw at the auto-retry release commit contains matching `package.json`, `lib`, `icon.svg`, and README.

### Task 6: Final DSH/profile verification and delivery

**Files:**
- No further source changes unless a verified test failure requires returning to its owning task。

- [ ] **Step 1: Verify repository boundaries**
  - Auto-retry: code branch/main, tag `v0.6.11`, release and npm version all match；canonical workspace remains clean except pre-existing ignored data.
  - Usage-stats: only this task’s index/README commit changed；pre-existing untracked files remain。
- [ ] **Step 2: Verify current DSH installation**
   - Inspect Runtime version, `Config.listConfigs(name:'@amer994/dsh-auto-retry')`, `plugin_manager.list_plugins`, and Client `settings.section` occupant。
  - Do not run production `/apply` or alter profile policy automatically；if HMR activates the changed local link, report any normal missing-policy backfill as an observed runtime effect。
- [ ] **Step 3: Re-run final gates**
   - Run `npm test`, `npm run test:runtime`, `git diff --check`, official index validation, public HTTP reads, and `npm view @amer994/dsh-auto-retry version`。
- [ ] **Step 4: Commit/close task state and report**
  - State exact code SHA, tag, Release URL, npm version, index URL, runtime version, test counts, and any unverified real-browser/model-request limits。
  - Do not claim the user’s Discover UI changed until they add the index source and the page is freshly observed。
