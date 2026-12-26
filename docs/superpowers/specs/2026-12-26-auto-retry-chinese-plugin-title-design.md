# 自动重试插件中文展示标题设计

## 意图

让 DSH 桌面端「我的 / 已安装」插件列表显示中文标题「断线重试」，同时保留稳定的包名 `@amer994/dsh-auto-retry`、Loader 行 ID `auto-retry` 和现有安装方式。

## 当前机制与约束

- 当前 DSH `0.4.0-alpha.2` 的 app-boot 读取已安装包导出的 locale JSON 中的 `meta.title` / `meta.description`；没有对应 locale 字段时，package-root 元数据回退到 `package.json.name` / `description`。客户端从元数据翻译中选择当前语言。
- 个人 Discover 索引的 `title.zh` 用于市场目录，不会自动成为安装包自己的展示元数据。
- 当前 `dsh-auto-retry/package.json` 暴露 `./package.json`、图标和 runtime，但没有 locale export 或 `locale` 发布文件；因此已安装列表回退显示包名。
- canonical 包目录存在既有未提交 `icon.svg` 变化；实现必须在干净的 `dsh-040-compat` 隔离工作树进行，不能覆盖或改动 canonical 图标。

## 考虑过的做法

1. **导出 locale metadata（选定）**：新增 `locale/zh.json` 与 `locale/en.json`，在 `meta.title` / `meta.description` 写本地化展示名和说明，并在 `package.json` 暴露 `./locale/*.json`、把 `locale` 纳入 `files`。这遵循当前 DSH 官方读取约定，不改安装身份。
2. **重命名 package**：会改变 npm / dependency / Loader identity，超出显示问题且有破坏性，拒绝。
3. **只改 Discover index title**：只影响 Discover，不会修复「我的 / 已安装」列表，拒绝。

## 范围与不做事项

- 只做本机 linked plugin 的显示 metadata，包版本仍为 `0.6.11`。
- 不发布 npm / GitHub Release、不打 tag、不改个人集合或旧兼容索引、不改 profile 依赖 / bundle、不改变插件 Host / Client 行为。
- 中英文均提供 title / description，避免英文 UI 继续回退为作用域包名。
- 验证 locale JSON shape、package exports/files contract 和插件完整测试；通过已安装 DSH 的 metadata reader 检查 package-root 展示文本，再刷新 / 重新打开 Plugin Manager 页面核实中文标题。

## 实现留白

标题使用「断线重试」；英文标题使用 `Auto retry`。描述简洁对应 README 功能。若 Plugin Manager 为已有 profile 进程缓存了显示 metadata，按当前 DSH 的实际刷新 / HMR 机制重新读取；不通过切换 profile 或安装另一版本规避缓存。
