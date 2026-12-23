# DSH 0.4 兼容修复与 Discover 索引设计

> 已按用户直接指令批准实施；随后用户明确授权两个仓库普通提交/推送、tag、GitHub Release和npm发布，并选择自有npm作用域`@amer994/dsh-auto-retry`。下文按该最新授权执行。

## 意图

让 `dsh-auto-retry` 在当前 DSH `0.4.0-alpha.1` 上保持真实可用，并把它加入现有的 Amer DSH 插件 Discover 索引，使用户只需添加一个索引源就能找到「使用统计」和「断线重试」。

## 当前证据

- 当前运行时与安装版 CLI 都是 `0.4.0-alpha.1`。
- 插件已经加载，`Config` 为 `schema`，设置导航中的 `auto-retry` occupant 为 active。
- 离线测试当前 89 项全部通过。
- 安装版 `test:runtime` 的 `/catalog` 失败来自旧测试夹具缺少 `ctx.get()`，不是生产 `modelController.catalog()` 的失败；加入 `get() => undefined` 后真实安装模块可返回原有 `groups/default` 形状。
- 安装版 `dsh-llm-retry` 已改为 `agent/request-finish`、`config.provider`、`reason.failure`，现有 runtime fixture 仍使用旧 payload。
- 当前生产代码还有三个真实边界缺口：
  1. 客户端只看 `status`，未把新版独立的 `writable:false` 当作只读；
  2. 只写 `llm-pi-ai` 和 `llm-deepseek`，未覆盖已挂载的 `llm-deepseek-account`；
  3. 任意 `aborted` + `hook` 都可能被当成自己的 idle watchdog，账号登出取消也会满足该条件。
- 上述三项已在当前源码、安装版契约或内存复现中确认；没有证据证明它们全部由本次升级引入，不把历史遗漏统称为新版回归。

## 目标

1. 让新版真实安装版 runtime smoke 通过，而不是只让离线 mock 通过。
2. 只读配置在 UI 上立即禁用选项和保存按钮。
3. 耐心档位应用和缺省策略补全覆盖所有已支持的可选 DeepSeek 路由：`llm-pi-ai`、`llm-deepseek`、`llm-deepseek-account`；不存在的 namespace 继续跳过。
4. 只有本插件发出的 `reason: 'auto-retry: idle watchdog'` 才能触发看门狗续跑。
5. 用 DSH 0.4 市场格式，把自动重试与使用统计放进同一个公开 index URL。

## 非目标与边界

- 不修改 DSH 安装包，不直接编辑生产 profile 文件或索引配置，不代用户点击「添加索引源」，不把现有本地 `link:` 安装改成 Git/npm 安装。
- canonical 仓库是当前桌面端的加载源，直接试改可能热重载。实施与失败用例先在临时隔离工作目录中完成，避免未验证代码影响现役任务；合入现役目录前先确认测试与复审结果。
- 新增账号 namespace 后，插件正常补缺逻辑可能通过 Settings 给未显式配置 `retryPolicy` 的账号路由补上当前耐心档位；这属于本设计需要用户确认的运行态影响。已有手工策略一律保留，不额外执行整档迁移或对生产路由调用 `/apply`。
- 完整测试与独立审查通过后发布 `v0.6.11` tag、GitHub Release和npm `@amer994/dsh-auto-retry@0.6.11`；严禁覆盖已被其他作者占用的未加作用域同名包。
- 不把尚未推送的本地 commit 写进公开索引。
- 不把当前 0.6.10 旧 commit 冒充已包含兼容修复的版本。
- 使用统计仓库已有其他任务的未跟踪文件；保持它们原样，不使用 `git add -A`、`clean`、`reset` 或 `stash` 收束本任务。

## 方案比较

### 方案 A：修复后加入现有公共索引（采用）

在 `dsh-auto-retry` 中完成修复并将包版本更新为 `0.6.11`，npm身份改为`@amer994/dsh-auto-retry`，提交普通 Git commit；取得该代码 commit 的完整 SHA 后，在 `token-usage-stats/dsh-usage-stats/plugin-market.json` 增加该作用域包条目，索引版本的 Git source 固定到该代码 commit。先公开已验证代码及发布渠道，再推送共享索引，使现有索引 URL 同时展示两个插件。

优点：用户只需添加一个索引源；与现有使用统计的分发方式一致；Git commit 固定，安装结果可复现。代价：索引仓库和插件仓库各有一个普通提交，需要保持同步。

### 方案 B：自动重试独立索引

在自动重试仓库内发布单独 `plugin-market.json`，用户再添加第二个 URL。

优点：仓库职责隔离。代价：当前仓库没有索引文件，必须额外维护第二个公开入口；用户体验较差。

### 方案 C：只修兼容，不进入 Discover

只修代码和测试，不修改公开索引。

优点：不涉及公开分发。代价：不能满足“插件 → 发现 → 添加索引源”这个目标。

## 具体设计

### 自动重试仓库

1. `lib/client.js`
   - 将只读判定改为 `snapshot === null || snapshot.status !== 'ready' || snapshot.writable === false`。
   - 增加 `status: ready, writable: false` 的 UI 回归测试。
2. `lib/index.js`
   - 将策略 namespace 抽象为可选目标集合，加入 `llm-deepseek-account`。
   - 每个 namespace 使用其自身 descriptor revision；缺席时跳过，存在但写入失败时报告失败。
   - `decideTurnAction()` 仅接受 `reason.kind === 'hook' && reason.reason === 'auto-retry: idle watchdog'`。
   - 保持既有 CAS、事务外写入和手工 retryPolicy 不覆盖语义。
3. `tests/server.test.mjs` / `tests/client.test.mjs`
   - 覆盖 account-only、pi+account、已有手工策略不覆盖、每个 namespace 的 CAS revision 与冲突、外部 hook 不续跑，以及只读快照下不发起保存。
4. `tests/runtime-contract.mjs`
   - synthetic context 提供 `get()`；认证优先使用跨版本不变的 `ctx.connection.authentication` 属性访问，避免依赖即将移除的点号服务键；确需使用关联服务键时按安装版契约选择，不能因换成冒号而破坏较早支持版的测试。
   - 依据真实安装版执行器注册的已知事件选择夹具：旧版 `agent/request-error` 使用旧 payload，新版 `agent/request-finish` 使用 `config.provider` 与 `reason: { kind: 'error', failure }`；未知事件必须报错，不可静默绕过断言。
   - 新事件对成功结束也会触发，必须额外断言 `stop` / `tool-calls` / `max-tokens` 不会因测试或迁移错误而无限重发。
5. `package.json`
   - 版本从 `0.6.10` 改为 `0.6.11`；保留已有 `engines.dsh: >=0.2.2-rc.2` 声明并避免无必要的新版本硬依赖。当前门禁接受 `0.4.0-alpha.1` 不等于已在声明范围内的全部旧版本上重新实测；交付明确列出本轮实测版本和未重测版本。

### 共享 Discover 索引

在现有 `token-usage-stats/dsh-usage-stats/plugin-market.json` 中保留使用统计条目，并新增：

- `name`: `@amer994/dsh-auto-retry`
- 中文标题：`断线重试`
- GitHub homepage/repository：`https://github.com/Amer-CN/dsh-retry-panel`
- 版本：`0.6.11`
- `source.type`: `git`
- `source.url`: `https://github.com/Amer-CN/dsh-retry-panel.git`
- `source.commit`: 修复代码提交的完整 40 位小写 SHA（不是索引提交 SHA）
- `publishTimestamp`: 首次公开该 Git 分发版本的 Unix 秒级时间，不使用毫秒或未来时间
- `engines.dsh`: 与插件 manifest 一致的 `>=0.2.2-rc.2`
- 如提供图标，固定到自动重试代码 commit 下的图标绝对 HTTPS URL；不能用共享仓库相对路径误指向使用统计图标

索引仍通过现有公开地址提供：

`https://raw.githubusercontent.com/Amer-CN/zcode-usage-stats/main/plugin-market.json`

### 公开顺序与保留约束

1. 先完成隔离修改、回归与复审，形成自动重试 `0.6.11` 代码提交。
2. 在用户确认的普通推送范围内，先推送自动重试代码，再匿名回读该完整 SHA 下的 manifest、入口与图标，确认仓库和版本一致。
3. 使用该已公开代码 SHA 更新共享索引，保留使用统计的全部既有版本和元数据；以官方解析器校验并核对安装目标。
4. 最后仅提交和推送共享索引的本任务精确路径，回读公共索引确认两个条目及 commit 正确。任一步失败就停在该步骤，不发布指向不存在代码的索引。
5. tag、GitHub Release、npm和共享索引各自回读验证，不因一个渠道成功就宣称全部发布。当前桌面的本地 `link:` 安装与 Discover 的 Git 安装渠道继续分开。

### 验收

- `npm test`：原 89 项加新增回归全部通过。
- `npm run test:runtime`：在安装版 DSH `0.4.0-alpha.1` 下通过认证路由、模型目录、官方 retry executor 和持久事件形状检查。
- 安装版 Config/Slots：`auto-retry` 继续为 schema/active，设置导航仍出现。
- 使用 DSH 官方 index validator 验证共享 index：格式、重复版本、完整 SHA、timestamp、LocalizedText 和 engines 全通过。
- GitHub raw index 返回 HTTP 200，且 index 中的 `source.commit` 对应自动重试代码提交。
- 两个仓库的本任务精确路径均已提交或清楚记录；原有非本任务文件和差异全部保留。不为追求空工作区删除未跟踪文件；公开tag/Release/npm分别验证到同一版本代码。

## 验证边界

本设计采用用户选择的方案 A。独立审查后将“隔离加载通过”收窄为实际已测的profile/runtime解析表和解析路径入口导入；实际Host Loader/Client registry及桌面渲染另行核验，不将绝对路径import当作完整加载证明。历史支持范围保留但本轮仅重新实测当前安装版，不宣称全部旧版本矩阵通过。
