<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/hero-dark.svg">
    <img src="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/hero-light.svg" width="100%" alt="dsh-better-compact — 把上下文压缩从黑盒变成透明可控的过程">
  </picture>
</p>

<h1 align="center">dsh-better-compact</h1>

<p align="center">
  <strong>把上下文压缩从黑盒变成透明可控的过程，复用 KV 缓存并精准保留近期对话。</strong><br>
  6 种压缩模式（默认 <code>handoff</code>）· 拖拽调节容量预算 · 独立摘要模型路由与思考等级继承 · 摘要图片检查点 · 实时只读诊断。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-better-compact"><img src="https://img.shields.io/npm/v/dsh-better-compact.svg" alt="npm 版本"></a>
  <a href="LICENSE"><img alt="Apache-2.0" src="https://img.shields.io/github/license/omdsh-dev/dsh-better-compact?color=blue"></a>
  <a href="package.json"><img alt="DSH 0.3.0-rc.1" src="https://img.shields.io/badge/DSH-0.3.0--rc.1-B86207"></a>
  <a href="https://github.com/omdsh-dev/dsh-better-dsh"><img alt="Part of Better DSH" src="https://img.shields.io/badge/part%20of-dsh--better--dsh-246FA3"></a>
</p>

<p align="center">
  <a href="#它能带来什么">核心价值</a> ·
  <a href="#六种压缩模式与增强能力">模式与能力</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#常用设置">设置</a> ·
  <a href="#图片检查点summaryimage">图片检查点</a> ·
  <a href="#开发">开发</a> ·
  <a href="#许可与致谢">许可与致谢</a>
</p>

> **本插件属于 [Better DSH](https://github.com/omdsh-dev/dsh-better-dsh)（`dsh-better-dsh`）增强套装**：支持单独安装使用，但**更推荐直接安装整个 Better DSH 套装**，一次获得工程预设（`eng-ptc` / `eng`）、统一集成设置台以及 Goal / Subagent / Ask User / PTC 全套协同增强（入口二选一，请勿同时显式添加）。

---

## 它能带来什么

- **不再盲猜什么时候会触发压缩**：设置页内置实时**可视化容量预算条**，支持直接拖拽或输入数字调节触发阈值（`thresholdRatio`）、保留区（`retainRatio` / `retainTokens`）与输出余量（`headroomTokens`），每一档改动立即反映到过程图。
- **交接式压缩（默认 `handoff`）**：将整段历史输入给摘要模型以尽量复用最新一轮的 KV 缓存，压缩后把保留的最近消息原样放在前面，再在末尾追加 `SUMMARY_PREFIX` + `<compacted-summary>` 交接摘要；也提供 `pre-handoff`、基于 Sidechat 的 `agentic-handoff` / `agentic-pre-handoff`、`native` 与可自由组合的 `custom`。
- **默认跟随会话模型与思考等级**：摘要模型留空时沿用当前会话模型，且 `reasoningEffort` 留空时**自动继承当前会话的思考等级**，避免切换参数导致 KV 缓存失效；显式指定其他摘要模型且 `reasoningEffort` 留空时，则使用目标模型的默认思考等级。同时支持按 `provider/model` 配置精细的 `modelPolicies` 覆盖规则。
- **可选图片检查点（`summaryImage`）**：在**全部 5 种增强模式**（除 `native` 外）中都可将检查点摘要正文渲染为固定字体、清晰排版的高清图片附着回上下文（同时保留 `SUMMARY_PREFIX` + `<compacted-summary>` 边界与原始 `rawOutput`）。
- **压缩全程可观测**：内置只读诊断接口（`/better-compact/api/inspect`）与设置页实时诊断视图，随时核对当前运行引擎生效的真实阈值与预算。

## 六种压缩模式与增强能力

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/modes-dark.svg">
    <img src="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/modes-light.svg" width="100%" alt="dsh-better-compact 六种压缩模式与增强能力">
  </picture>
</p>

| 模式 | 摘要输入范围 | 压缩后消息顺序 | 说明与适合场景 |
| --- | --- | --- | --- |
| **`native`** | 宿主原生行为 | 宿主原生行为 | 原样透传给 DSH 原生摘要器，同时沿用本插件的预算控制与诊断 |
| **`handoff`**（默认） | **整段当前历史**（含保留尾部） | `recent...` → `SUMMARY_PREFIX` + `<compacted-summary>` | 最大化命中 KV 缓存并让摘要看见完整上下文；末尾追加交接摘要 |
| **`pre-handoff`** | **保留尾部之前的历史** | `SUMMARY_PREFIX` + `<compacted-summary>` → `recent...` | 经典前置摘要布局，最近消息紧接在摘要之后 |
| **`agentic-handoff`** | Sidechat 内存 fork（整段历史） | `recent...` → `SUMMARY_PREFIX` + `<compacted-summary>` | 以与主会话相同的 preset、工具 schema、模型与思考等级启动 Sidechat 核查并写入 `$DSH_HOME/cache/better-compact/handoffs/<session_id>/handoff_v{n}.md`；未写入时自动降级为 `handoff` |
| **`agentic-pre-handoff`** | Sidechat 内存 fork（保留尾部之前） | `SUMMARY_PREFIX` + `<compacted-summary>` → `recent...` | 与 `agentic-handoff` 相同机制，但分叉点在保留尾部之前；未写入时自动降级为 `pre-handoff` |
| **`custom`** | 由 `customPlacement` 决定（`handoff` / `pre-handoff`） | 由 `customPlacement` 决定 | 自定义 `customPrompt`，可正交组合 `customPlacement` 与 `customGenerator`（`oneshot` / `agentic`），并可选覆盖 `customSummaryPrefix`；提示词支持 `{{handoffPath}}` 等模板变量 |

**Agentic 模式行为细节**：

- **KV 缓存与工具安全**：使用宿主官方 Sidechat 内存 fork，不改写工具 schema（不调用 `tools.restrict`）；改用 `tools.guard` 锁定写权限，仅允许写入当前会话的 `$DSH_HOME/cache/better-compact/handoffs/<session_id>/handoff_v{n}.md`，禁止修改工作区其他文件。
- **两段式步数催促与兜底**：第 10 步注入首次催促（收尾并写入交接文件）；第 12 步注入最终警告（随后终止执行）；若最终未生成非空交接文件或环境不支持 Sidechat，则自动回退到对应的单次模式（`handoff` / `pre-handoff`）。

**行为边界说明（与旧版差异）**：

- 旧配置中的 `mode: "goal"` 在读取时会自动兼容映射为 `"handoff"`，不再报错。
- 摘要输出仅校验为**非空文本**，不再强制检查五段固定标题。
- 不再自动向 `handoff` / `pre-handoff` / `agentic-*` 注入权威状态块（仅 `custom` 模式在提示词中显式写出变量时展开）。
- 不再对摘要或交接文件执行正则密钥脱敏。
- 手动 `/compact` 保留 `retainTokens = 0`，提交检查点后即停止，不再自动续跑下一轮对话。

## 快速开始

验收基线为 **DSH `0.3.0-rc.1`**，发布包已含预构建产物，安装即用。本插件是 **[Better DSH](https://github.com/omdsh-dev/dsh-better-dsh)** 套装的一部分，**推荐直接安装完整套装**：

```sh
# 推荐：安装 Better DSH 全家桶（已包含本插件、工程预设与统一集成设置台）
dsh plugin --profile <profile> add dsh-better-dsh

# 或仅单独安装本插件
dsh plugin --profile <profile> add dsh-better-compact
```

> 安装或升级后请**重启对应 profile**；不要同时显式添加本插件与 `dsh-better-dsh`（保留一个入口即可）。

## 常用设置

在 Plugins 页的 `dsh-better-compact`（或 Better DSH 的「集成设置 → Compaction」）打开设置页，按「容量 → 策略 → 生成 → 高级 → 诊断」顺次浏览：

| 设置分组 | 关键配置项 | 默认值 | 说明 |
| --- | --- | --- | --- |
| **容量与预算** | `auto` / `thresholdRatio` / `retainRatio` / `headroomTokens` | `true` / `0.8` / `0.16` / `65536` | 控制何时自动触发、保留最近多少内容以及为输出预留多少余量 |
| **压缩模式** | `mode` | `handoff` | 切换 6 种压缩模式；旧值 `goal` 自动映射为 `handoff` |
| **自定义模式** | `customPrompt` / `customPlacement` / `customGenerator` / `customSummaryPrefix` | 空 / `handoff` / `oneshot` / 空 | 配置自定义指令（支持 `{{handoffPath}}` 等变量）、位置/输入范围、生成方式与可选摘要前缀（留空使用默认 `SUMMARY_PREFIX`） |
| **摘要生成** | `summarizationProvider` / `summarizationModel` / `reasoningEffort` / `cachePriority` | 沿用会话模型与思考等级 / `cachePriority: true` | 跟随会话模型且 `reasoningEffort` 留空时继承当前思考等级以保 KV 缓存；切换为其他摘要模型且留空时采用目标模型默认值 |
| **模型覆盖与重试** | `modelPolicies` / `compactionRetries` / `maxOverflowRetries` | `[]` / `1` / `1` | 按 `provider/model` 粒度覆盖预算与重试策略 |
| **图片检查点** | `summaryImage` / 字号 / 行高 / 边距 / 页码 | 关闭 / `12px` / `17px` / `22px` / 无页码 | 在全部 5 种增强模式下将摘要正文渲染为图片附着（详见下节） |

> **生效提示**：压缩引擎在加载时读取一份冻结快照以保证单次会话口径一致，修改配置保存后请**重载 profile** 让运行中的引擎采用新参数。

## 图片检查点（`summaryImage`）

开启 `summaryImage` 后，在全部 5 种增强模式（`handoff`、`pre-handoff`、`agentic-handoff`、`agentic-pre-handoff`、`custom`）下，压缩生成的检查点摘要正文会被渲染为清晰排版图片附着到上下文中（底层排版与字体校验详见 [docs/SUMMARY-IMAGE.md](docs/SUMMARY-IMAGE.md)）：

- 固定使用 **Noto Sans SC** 字体，确保跨设备排版完全一致；
- 可在设置页一键从 npm 下载字体（源站优先，镜像回退），也可在开发环境运行 `npm run font:fetch` 预取；
- 字号（`9–16px`）、行高（`12–30px`）、边距（`8–44px`）与是否显示页码均可在设置页自由调整。

## 开发

```sh
npm install                        # 安装构建与测试工具链
node scripts/link-dsh-types.mjs    # 关联本地已安装 DSH 的类型声明
npm run typecheck                  # host 与 client 端 TypeScript 检查
npm run build                      # tsdown + tsc 构建产物与声明
npm test                           # 单元与组件测试
npm run font:fetch                 # 可选：预取图片检查点完整字体
npm run smoke                      # 真实 DSH 0.3.0-rc.1 宿主冒烟
```

详细实现与测试说明见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

## 许可与致谢

- 本插件以 [Apache License 2.0](LICENSE) 发布。
- 第三方归属与完整许可文本见 [third-party/NOTICE](third-party/NOTICE)：
  - **OpenAI Codex**（`openai/codex`，Apache-2.0，Copyright 2025 OpenAI）：适配了 `SUMMARY_PREFIX` 与 `CONTEXT CHECKPOINT COMPACTION` 单次交接摘要提示词。
  - **mattpocock/skills**（`skills/productivity/handoff/SKILL.md`，MIT，Copyright (c) 2026 Matt Pocock）：适配了 `agentic-handoff` / `agentic-pre-handoff` 使用的 agentic 交接文档提示词。
  - **DeepSeek Harness**（`@deepseek-ai/*`，MIT，Copyright (c) 2026 DeepSeek）：适配了原生预算/范围公式、摘要请求形状与 preset 副本。
  - **Noto Sans SC**（`@betteroffice/fonts-cjk@0.4.2`，OFL-1.1）：`summaryImage` 使用的固定字体，按需从 npm 下载并缓存，不随包再分发。
