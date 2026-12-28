# dsh-auto-retry 项目说明

canonical 源码目录是 `F:\AIXM\DSH-Plugins\dsh-auto-retry`，不是当前 Desktop 的实际加载源；
Desktop 使用 profile 内的 registry 安装，`.worktrees/` 也是隔离开发副本。修改先隔离验证，不把 checkout 变化当作安装已更新。
以后维护、修复、升级请直接把这个文件夹作为项目打开，不要在
`F:\AIXM\PC-GL` 里开会话；PC-GL 只是早期临时工作区。

## 这是什么

DeepSeek Harness（DSH）插件：设置里的「断线重试」卡片。
请求级重试 + 回合级自动继续 + 同轮截断续写 + 压缩吞轮恢复 +
卡住检测 + 备用模型故障转移 / 推理强度下拉。

- 仓库：https://github.com/Amer-CN/dsh-retry-panel
- 当前版本：`0.6.13`；npm 包名 `@amer994/dsh-auto-retry`；测试基线：服务端 73 + 版本 5 + 客户端 20，全套用 `npm test`。
- License：MIT
- 无构建步骤：`lib/*.js` 就是发布产物

## 目录

```text
lib/index.js        Host 侧：Config、retryPolicy 写入、自动继续/看门狗/故障转移/冷扫描
lib/client.js       浏览器侧：设置卡片 + 设置导航图标（lazy-CJS + 纯内联样式）
icon.svg            插件面板图标（package.json `icon` 字段）
locale/             已安装列表和详情使用的中英文展示标题、描述
cordis.patch.yml    bundle patch，只插入 auto-retry 一行
tests/              离线回归测试
assets/             README 截图
.work/              本地测试/调研产物，已 gitignore，不提交
scripts/retro-metrics.ps1 复盘提交与返工热点的可重跑统计脚本
```

## 环境

- Windows，当前工作环境 DSH `0.4.0-rc.1`（桌面端走 nightly 通道，升级频繁；升级后按「DSH 升级复检」跑一遍）
- Node.js 24（本机 `D:\Program Files\nodejs\node.exe`）
- 测试依赖 `@deepseek-ai/schemastery@3.18.5`。不想让 pnpm 联网下载时，可把 junction
  指到任意 3.18.5 副本（例如 `.work\pkg\node_modules\@deepseek-ai\schemastery`）：

```powershell
New-Item -ItemType Junction `
  -Path 'F:\AIXM\DSH-Plugins\dsh-auto-retry\node_modules\@deepseek-ai\schemastery' `
  -Target 'F:\AIXM\DSH-Plugins\dsh-auto-retry\.work\pkg\node_modules\@deepseek-ai\schemastery'
```

## 测试

```powershell
node tests/server.test.mjs
node tests/client.test.mjs
# 或
npm test
# 用当前安装版 DSH 跑隔离宿主契约 smoke（不访问用户 profile）
npm run test:runtime
```

## 本地真机测试

测试 profile：`.work/home/profiles/devtest`，已 link 到本仓库。

```powershell
$env:DSH_HOME='F:\AIXM\DSH-Plugins\dsh-auto-retry\.work\home'
$env:ELECTRON_RUN_AS_NODE='1'
$env:MOCK_API_KEY='test-key'
$exe='D:\Program Files (x86)\DeepSeek Harness\DeepSeek Harness.exe'
$bin='D:\Program Files (x86)\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'
$argLine = '"' + $bin + '" --profile devtest --port 18784 --no-open'
Start-Process -FilePath $exe -ArgumentList $argLine
```

Mock LLM（另一个终端）：

```powershell
$env:MOCK_PORT='18777'; $env:MOCK_FAIL='2'; $env:MOCK_LOG='F:\AIXM\DSH-Plugins\dsh-auto-retry\.work\lab\requests.log'
node .work\lab\mock-server.mjs
```

浏览器自动化脚本：`.work\lab\cdp-eval.cjs`（`CDP_PORT`、`DSH_PORT` 环境变量）。

## DSH 升级复检

桌面端是 nightly 通道，客户端更新频繁。每次 DSH 升级后按这套最小核查（约 10 分钟）：

1. `npm test`：服务端 73 + 版本 5 + 客户端 20 必须全绿。
2. 用上面的 devtest 启动 rc.X，跑 `--dump-config`：确认 `- id: auto-retry` 条目、
   config 与 `permissions` 都在，退出码 0。
3. 打开启动日志里的 `?token=` 地址 → 设置 → 断线重试：卡片能渲染、改档能保存，
   保存后 `providers.*.retryPolicy` 写入设置文档；插件面板 `dsh-auto-retry` 行和
   设置导航「断线重试」行都应显示自定义图标（不是默认齿轮）。
4. mock `MOCK_FAIL=2` 发一条消息：应产生 3 个请求（2×429 + 200）、只显示一条回答。
5. 判据：以上通过即「无需适配」；任何一步失败，先 diff 上游
   `npm pack @deepseek-ai/dsh@<新版本>` 的 `lib/*.js`，重点看插件触及的契约点：
   `settings.describe/mutate/configure`、`settings/document-updated`、
   `slots` + `configForms`（卡片/导航图标注册）、`readPluginMeta()` + `iconOf()`
   （插件面板图标）、`agents` 事件与 `steer/followup`、
   `webServer.register` 的 `auth` 与 owner Peer、
   `modelController.catalog / sessionController.list / .resolveAgent`、
   选型入口（0.2.2 起是 `agent.model.select`）、
   冷会话事件读取（0.2.2 起是 `sessionQuery.readSession`）。
   注意：这些被删的 API 都是**静默降级**（守卫处直接 return 或 logger.warn），
   所以 3、4 步全过也不代表功能齐全——必须额外跑 6、7。
6. 故障转移：mock1 持续失败 → 日志出现 `auto-retry: failover to <p>/<m>`，
   session 里出现 `model/selection` 且下一条 `request/header` 换了 provider。
7. 冷会话恢复：让一个回合以 error 收场后**强杀** devtest，再重启；
   启动日志应出现 `auto-retry: boot scan recovered` 并自动补「继续」。

rc.3 → rc.5 的复检结论：上游改动是思考内容展示、对话标签提示、MCP 资源能力判断与
日志流修补；插件触及的全部契约点（涉及 24 个上游包；306 个包做了全量运行时哈希比对）
无一变化，**无需改代码**（2026-10-30，真机全项通过）。

rc.5 → 0.2.2-rc.1 的复检结论：**需要适配**。上游这次不是静默版本号跳动——cordis
4.0.5→4.1.0、schemastery 3.19.0、会话选型改为投影、控制器大改；45 个契约点里
43 个 SAFE、2 个 RISK，而这两个恰好都是**静默降级**（守卫处 return，日志只有一条 warn）：
`SessionController.inspect()` 删除 → 冷会话开机恢复整段失效；
`agents.selectForNextRequest()` 删除 → 备用模型故障转移失效。
已迁移到 `sessionQuery.readSession()` 与 `agent.model.select()`，并保留旧入口回退
（2026-11-07；真机六项全过，含故障转移与强杀重启后的冷会话恢复）。教训：**卡片能开、
重试能跑，不代表功能齐全**——每轮复检必须单独验证故障转移与冷扫描（见上面第 6、7 步）。

## 桌面端安装关系

`C:\Users\Admin\.dsh\profiles\desktop` 里：

- `package.json` 的 `dsh.profile.bundles` 使用正式包名 `@amer994/dsh-auto-retry`。
- 2026-12-27 已从源码 link 切到 registry 精确版本；安装版本以该 profile 清单、lockfile、workspace 和实际包共同核对，不以本源码版本推断。
- registry 原位升级走 Plugin Manager 的版本更新/HMR 流程，不强装占用中的 `node_modules`。Web 当前未安装重试插件，不因 Desktop 更新而新增。

## 发布

1. 改 `package.json` 版本号
2. 跑 `npm test`（服务端 + 版本 + 客户端）
3. 只暂存本任务精确路径并提交，禁止 `git add -A` 混入其他任务文件
4. 确认远端 `main` 可快进，再以验证过的完整代码 SHA 创建 annotated `vX.Y.Z` tag 并推送该提交到远端 `main`；从隔离树发版时不要推本地 canonical 的 `main` 引用。
5. `gh release create vX.Y.Z --title ... --notes ...`
6. 确认 npm 登录账号 `amer994`、包名 `@amer994/dsh-auto-retry` 后发布；未加作用域的同名包属于他人，禁止覆盖
7. 个人 Discover 集合索引在 `Amer-CN/dsh-plugins`；代码先公开并回读，再更新集合索引中的固定 Git SHA，最后推送集合仓库

## 硬约束

- **不要手写裸 `- id: auto-retry` 当新条目**：裸条目只覆盖已有条目，
  新条目必须通过 bundle patch 的 `- insert:` 或 profile bundles 安装。
- 不引入构建链；客户端只 `require('react')`，样式内联，不注入全局 CSS。
- 颜色用 `--dsw-alias-*` token；控件几何对齐官方（Switch 36×20、Input 32/8）。
- `.work/`、`node_modules/` 不提交。

## DSH STORE 契约

- 运行时依赖只有 `@deepseek-ai/schemastery@3.18.5`，已用根目录 `pnpm-lock.yaml` 固定
- Bundle Patch 声明 `permissions: { network: true, storage: false }`
- 网络只用于浏览器同源 `/api/auto-retry/{apply,catalog,version}`；唯一外部请求是
  用户点「检查更新」时读取 GitHub 公开 tag 列表（只读、不下载、不安装）。
- 无生命周期脚本、无文件/凭据访问、无外部服务；详见 `README.md` 和 `SECURITY.md`
- 修改依赖/权限后跑测试、`--dump-config`，再推默认分支等自动复检

## 已知限制 / 待办

- 冷会话扫描只覆盖最近 10 分钟、最多 5 个
- 路由健康表只在内存，重启清空；没有请求前预判绕行
- 没有弹窗/看板、按错误码自定义触发矩阵
- 备用模型目录优先 `modelController.catalog()`，缺席时兼容 `sessionController.modelCatalog()`；都不可用时退回手输
- 同步读会话事件（`snapshotEvents` / `eventAt`）在宿主 rc.5 均被标 deprecated；
  等上游给出同步等价替代（投影/订阅）后再迁移，现有逻辑属于宿主允许「暂不迁移」的范围

## DSH 0.2.2-rc.1 → 0.2.2-rc.3 复检（2026-11-14）

目标版本 `0.2.2-rc.3`（安装包实测）。本次只有 `upgrade-guide/v0.2.2-rc.1/`
一节；逐项核对后，与本插件相关的升级项为 0（`Session.append` 重载与
subagent 中断默认值两项也确认本插件未使用），账号、Forge、CUA、终端、
Web 搜索、窗口拖拽等其余项均不涉及本插件。结论：**无需改代码**。

复检通过项：

- `npm test`：服务端 44 + 客户端 13。
- `--dump-config` 退出码 0，`auto-retry` 条目与 `permissions` 正常。
- 真机：设置卡渲染/保存；插件面板与设置导航图标正常。
- mock `MOCK_FAIL=2`：2×429 + 200，最终只显示一条回答。
- 故障转移：mock1 持续 429 → 切到 mock2，mock2 200。
- 冷会话恢复：error 回合后强杀 devtest；重启后 raw session 出现新的「继续」
  回合（turn 5 起），随后按 2s/4s/8s/16s 指数退避自动继续。
- 未复测：看门狗取消与 `agent/turn-stopping` 同轮截断续写；本轮升级指南
  未触及这些契约，后续发布兼容版本时可补测。

兼容性发布：`0.6.5`（2026-11-14；仅版本与文档更新，功能代码与 0.6.4 相同）。

## 0.6.13 图标（插件面板 + 设置导航）

DSH 0.2.2 起插件元数据和设置导航都能带自定义图标，两处走的是**两套不同机制**：

- **插件面板**：`package.json` 根字段 `"icon": "./icon.svg"`。宿主
  `dsh-app-boot` 的 `readPluginMeta()` / `iconOf()` 读包清单的 `icon`，也接受
  `exports` 里的 `<specifier>/icon` 回退；只收 SVG/PNG/JPEG/WebP、≤256 KiB，
  且必须留在包目录内。`files` 里也要带上 `icon.svg`，否则 npm 发布后图标丢失。
- **设置导航**：`lib/client.js` 注册 `settings.section.icon` 座位（list + inline），
  `id` 必须与 `settings.section` 的 `id` 一致（本插件是 `auto-retry`），
  宿主按 id 对齐后传给组件 `{ size, active }`。DSH 0.2.1 没有这个座位时，
  按 usage-stats 的兼容写法 `ctx.slots.inject()` 的回调不会执行，旧宿主仍只显示默认齿轮。
- 两处图形刻意不同：插件面板自 0.6.13 起是透明蓝色渐变循环箭头（`icon.svg`），与个人 Discover 图稿一致；
  设置导航是 24 视框、`currentColor`、2px 描边的纯线性循环箭头，与官方导航同视觉重量。
- 旧版 0.6.12 及以前的正式包仍带深色圆角底，重装旧版不会替换图标。客户端图标测试同时核对宿主元数据入口、透明图稿和确认过的原始素材；设置导航图标保持不变。

## 0.6.3 适配项（DSH 0.2.2-rc.1）

两处上游 API 删除导致的**静默失效**，均按「新入口优先、旧入口回退」修：

- **故障转移**：`sessionController.agents.selectForNextRequest()` → `agent.model.select()`
  （0.2.2 把选型改成会话投影 `model/selection`，选型权下放到 Agent 自身）。
- **冷会话开机恢复**：`sessionController.inspect()` → `sessionQuery.readSession()`；
  并用 `Symbol.dispose` 之外的方式不依赖租约。冷读会为中断回合补
  `turn/end{reason.kind:'interrupted'}`，现在与「日志里没有 turn/end」等价处理。

两个入口都保留旧 API 回退，`engines.dsh` 无需提高。测试从 40 增到 44（新增 4 项专测新旧分支）。

## 0.6.2 加固项（rc.5 审计发现的历史遗留）

- 工具结果关联同时认 `message.toolCallId`、`message.source.callId`、content 里的
  `tool-result` 分片与 `data.callId`，幂等护栏不再退化为「视为已完成」
- 历史失败计数优先用 `snapshotEvents()` 一次取窗口，老宿主回退 `eventAt()`；
  读取异常一律返回 0，不打断 `turn/end`
- `maybeFirstInstall()` 增加重入保护，避免 `describe()` 同步广播
  `settings/document-updated` 时重复首装写入

## Provider policy backfill contract

- 自动补缺和耐心档位应用，都必须把 `settings.describe()` 的 descriptor `revision` 传给
  `settings.mutate()`。CAS 冲突要拒绝旧写，并由保留的 document-updated 通知重新检查。
- 任一 namespace 的设置描述读取失败，`/apply` 必须返回失败，不可把不可读 namespace
  当成不存在；客户端需保留 `pendingApply`，让用户可以重试。
- 延后设置写入时必须脱离 HMR `AsyncLocalStorage`；Host 正在 `hmr.runExclusive()` 启动插件时，
  不等待排在当前事务之后的配置编辑，否则构成等待环。DSH rc.5 的
  `ctx.get('hmr').executing` 是内部字段，升级宿主后先重新核对。
- 触碰 provider 补缺、settings 写入或 HMR 调度时，回归测试必须覆盖 ALS 传播和 revision 冲突。
  真实踩坑：普通 timer/mock mutate 测试全绿，桌面 profile 的 Magpie provider 仍回落到 `(5/5)`；
  过期自动写还可能覆盖用户排队中的手工策略。

## 0.6.11 DSH 0.4 复检（2026-12-24）

- 当前实测 `0.4.0-alpha.1`；三个功能缺口属于本轮审计发现，不保证均由本次升级引入。
- 账号路由 `llm-deepseek-account` 纳入策略应用与补缺，保持自身 revision CAS、手工策略保护和 HMR ALS 回归。
- 只读判断包含 `writable:false`；外部 hook（含账号登出）不触发 watchdog 继续，成功后自身 watchdog 仍能恢复。
- runtime fixture 为 catalog 提供 Context.get；认证使用 connection.authentication 属性；按真实执行器事件选择新旧 payload，成功 stop/tool-calls/max-tokens 不重试。
- npm 改为自有作用域 `@amer994/dsh-auto-retry`，Host 行和客户端模块使用相同包名；稳定条目 id 和 Config namespace 仍为 `auto-retry`。
- 安装版隔离 profile/runtime 表验证旧 `dsh-auto-retry` link 别名与新作用域条目指向同一 Host 包目录，Host 入口可通过解析出的路径导入；未验证另一套实际 Loader 或 Client registry 加载，也未手改生产 profile、不改变其安装渠道。
- 当前门禁共 97 项（73+5+19）。仅当前安装版重新实测，声明下限 `>=0.2.2-rc.2` 不变；UI截图、真实模型请求、整机重启仍未验收。

## 0.6.10 DSH 0.3 适配（2026-12-17）

- DSH `0.3.0-rc.3` 的 `/api/auto-retry/*` 路由使用 `auth: required`，且 handler
  继续只允许 owner Peer；移除旧 `connection.requestRejection()` 依赖。
- 备用模型目录优先使用 `modelController.catalog()`；缺少新服务时才回退旧的
  `sessionController.modelCatalog()`。
- `INVALID_TOOL_ARGUMENTS` 加入四档显式 retryable codes；desktop 的 13 个 pi-ai
  provider 和 `llm-deepseek` 只追加该码，预算、退避和其他 codes 不变。
- 官方 `session-auto-resume` 存在时，插件冷扫描跳过 open/interrupted Session，避免重复
  发送继续；插件仍恢复终态可恢复错误。无官方服务时保留旧行为。
- 测试：服务端 67 + 版本 5 + 客户端 17；`npm run test:runtime` 使用安装版 WebServer、
  Connection、模型目录和官方执行器通过真实 loopback HTTP 验证；不读取生产凭据或 profile。
  真实桌面 UI、模型网络请求与整机重启仍未执行，不得将它们记成已验证。
- 触碰恢复状态机时，必须覆盖完整周期而非只断言「发了一次继续」：本轮曾在 stop
  后直接 return 导致旧 streak 污染下一条人工任务；另一个外层取消标志曾禁用重注入后的
  新扫描。现有成功后再失败、持久历史重建、卸载与重新注入测试必须保留，并核对安装版事件形状。

## 0.6.8 更新提示（2026-12-03）

- 新增 `GET /api/auto-retry/version`：默认只回本地版本，**不联网**；
  `?check=1` 才读 GitHub tags（`api.github.com`，失败退 `tags.atom`），
  6 小时缓存、失败 30 分钟重试，结果只在内存。
- 新增 `lib/version-core.js`：版本解析/比较/挑最新/atom 解析/缓存判断，
  纯函数，服务端与测试共用。
- 设置卡底部显示「当前版本 vX」+「检查更新」按钮；有新版显示
  `最新 vY · 在插件目录 git pull 后重启 DSH`，**不下载、不安装**。
- `SECURITY.md` 的边界同步更新：唯一外部网络是只读 tag 列表，且默认不发起。
- 测试：服务端 51 + 版本 5 + 客户端 17。
- 说明：`link:` 安装时宿主 Plugins 页不会出现一键更新（宿主只支持 registry
  或钉死 commit 的 git），所以这里给命令而不是自动安装。

## 0.6.7 provider 补缺（2026-12-03）

- `applyMissingPolicies` 从「所有 provider 都缺才写」改成**逐个 provider 补缺**：
  已有 `retryPolicy` 的一律不动，只给缺的写当前档位。
- `settings/document-updated` 不再只在首装时检查：事件本身不写（HMR 事务内
  mutate 会撞 "HMR transactions cannot be nested"），改为延后 50ms 在独立任务里
  重查；设置期间 `describe()` 同步广播由 `firstInstallRunning` 挡住，避免自激循环。
- 死磕预算从 `Number.MAX_SAFE_INTEGER` 调整为 `999`：DSH 重试标签是
  `node.mode === 'normal' ? maxRetries : '∞'`，normal 模式会原样显示数字；999 次
  按 60s 上限足够长时挂机，且避免 16 位数不可读。
- 测试：服务端 48 + 客户端 16。desktop profile 的 14 个 provider 与 `llm-deepseek`
  已统一为 `normal` / `999` / 显式瞬时错误码（2026-12-03）。

## 0.6.6 安全补丁（2026-12-02）

- `CONTENT_REFUSED`、账号/模型能力类错误加入永久错误分类，不再自动继续。
- `STREAM_CLOSED` 加入请求级 retryableCodes。
- 「死磕」档从 `mode: always` 改为 `mode: normal` + `Number.MAX_SAFE_INTEGER`：
  瞬时错误仍长期重试，认证/拒答/上下文等永久错误会停止；`QUOTA` 仅保留在
  normal/long 档以兼容网关误标，死磕档不重试真实额度耗尽。
- `MALFORMED_RESPONSE` 纳入请求级可重试错误。
- 自动继续消息 source 改为 `{ kind: 'auto-retry' }`；历史失败计数遇到真实
  `source.kind: 'user'` 消息时清零，插件自身消息不清零。
- 设置卡只有耐心档位变化或上次 provider 应用失败时才调用 `/api/auto-retry/apply`，
  避免修改看门狗/延迟时覆盖手工 retryPolicy；`pendingApply` 纳入 dirty 判定，
  宿主推送快照后仍保留“再点一次保存”的重试入口。
- 备用模型解析取 `/` 与 `:` 中更早出现的分隔符，支持
  `provider:model/with-slash#effort`。
- 测试：服务端 47 + 客户端 16，全绿。
- 注意：desktop profile 中 `llm-deepseek` 及 11 个 `llm-pi-ai` provider 的手工
  `retryPolicy` 已于 2026-12-02 同步改为 `normal` + 高次数预算 + 显式瞬时错误码，
  与死磕档安全语义一致。
