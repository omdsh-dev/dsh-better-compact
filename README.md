<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/hero-dark.svg">
    <img src="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/hero-light.svg" width="100%" alt="dsh-better-compact — 把上下文压缩从黑盒变成透明可控的过程">
  </picture>
</p>

<h1 align="center">dsh-better-compact</h1>

<p align="center">
  <strong>把上下文压缩从黑盒变成透明可控的过程，让长会话反复压缩后依旧不丢目标。</strong><br>
  4 种压缩模式 · 拖拽调节容量预算 · 独立摘要模型路由 · 摘要图片检查点 · 实时只读诊断。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-better-compact"><img src="https://img.shields.io/npm/v/dsh-better-compact.svg" alt="npm 版本"></a>
  <a href="LICENSE"><img alt="Apache-2.0" src="https://img.shields.io/github/license/omdsh-dev/dsh-better-compact?color=blue"></a>
  <a href="package.json"><img alt="DSH 0.3.0-rc.1" src="https://img.shields.io/badge/DSH-0.3.0--rc.1-B86207"></a>
  <a href="https://github.com/omdsh-dev/dsh-better-dsh"><img alt="Part of Better DSH" src="https://img.shields.io/badge/part%20of-dsh--better--dsh-246FA3"></a>
</p>

<p align="center">
  <a href="#它能带来什么">核心价值</a> ·
  <a href="#四种压缩模式与增强能力">模式与能力</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#常用设置">设置</a> ·
  <a href="#图片检查点summaryimage">图片检查点</a> ·
  <a href="#开发">开发</a>
</p>

---

## 它能带来什么

- **不再盲猜什么时候会触发压缩**：设置页内置实时**可视化容量预算条**，支持直接拖拽或输入数字调节触发阈值（`thresholdRatio`）、保留区（`retainRatio` / `retainTokens`）与输出余量（`headroomTokens`），每一档改动立即反映到过程图。
- **压完不丢主线与验收标准**：默认采用 `goal`（目标导向）压缩模式，围绕当前目标、已验证结论和未完成约束提炼摘要，也可以一键切换到 `file-handoff`、`native` 或 `custom`。
- **把摘要工作交给更合适的模型**：支持单独配置摘要专用的 `provider`、`model` 与 `reasoningEffort`，还可以针对不同上下文窗口的模型配置精细的 `modelPolicies` 覆盖规则。
- **可选图片检查点（`summaryImage`）**：把检查点摘要渲染成固定字体、清晰排版的高清图片附着回上下文，减少长摘要文本 token 占用。
- **压缩全程可观测**：内置只读诊断接口（`/better-compact/api/inspect`）与设置页实时诊断视图，随时核对当前运行引擎生效的真实阈值与预算。

## 四种压缩模式与增强能力

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/modes-dark.svg">
    <img src="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/modes-light.svg" width="100%" alt="dsh-better-compact 四种压缩模式与增强能力">
  </picture>
</p>

| 模式 | 适合场景 | 做了什么 |
| --- | --- | --- |
| **`goal`**（默认） | 多轮编码、重构与长期目标 | 聚焦当前目标、关键决策、文件进展与待办事项，压完不断线 |
| **`file-handoff`** | 超长会话、需要保留大量上下文细节 | 将完整交接内容写入本地文件，对话中仅保留精炼索引按需回读 |
| **`native`** | 希望保持上游原生摘要风格 | 沿用 DSH 原生摘要提示词，同时享受本插件的预算控制、摘要路由与诊断 |
| **`custom`** | 团队有固定交接格式或审计要求 | 自定义压缩提示词（默认预填 `goal` 指令模板方便微调） |

## 快速开始

验收基线为 **DSH `0.3.0-rc.1`**，发布包已含预构建产物，安装即用：

```sh
# 单独安装本插件
dsh plugin --profile <profile> add dsh-better-compact

# 或安装 Better DSH 全家桶（已包含本插件）
dsh plugin --profile <profile> add dsh-better-dsh
```

> 安装或升级后请**重启对应 profile**；不要同时显式添加本插件与 `dsh-better-dsh`（保留一个入口即可）。

## 常用设置

在 Plugins 页的 `dsh-better-compact`（或 Better DSH 的「集成设置 → Compaction」）打开设置页，按「容量 → 策略 → 生成 → 高级 → 诊断」顺次浏览：

| 设置分组 | 关键配置项 | 默认值 | 说明 |
| --- | --- | --- | --- |
| **容量与预算** | `auto` / `thresholdRatio` / `retainRatio` / `headroomTokens` | `true` / `0.8` / `0.16` / `65536` | 控制何时自动触发、保留最近多少内容以及为输出预留多少余量 |
| **压缩模式** | `mode` / `customPrompt` | `goal` / 空 | 切换 4 种策略；`custom` 模式下编写自定义指令 |
| **摘要生成** | `summarizationProvider` / `summarizationModel` / `reasoningEffort` / `cachePriority` | 沿用主模型 / `cachePriority: true` | 为压缩摘要指定独立模型，或优先命中已有提示词缓存 |
| **模型覆盖与重试** | `modelPolicies` / `compactionRetries` / `maxOverflowRetries` | `[]` / `1` / `1` | 按 `provider/model` 粒度覆盖预算与重试策略 |
| **图片检查点** | `summaryImage` / 字号 / 行高 / 边距 / 页码 | 关闭 / `12px` / `17px` / `22px` / 无页码 | 开启后将摘要渲染为图片附着（详见下节） |

> **生效提示**：压缩引擎在加载时读取一份冻结快照以保证单次会话口径一致，修改配置保存后请**重载 profile** 让运行中的引擎采用新参数。

## 图片检查点（`summaryImage`）

开启 `summaryImage` 后，压缩生成的检查点摘要会被渲染为清晰排版图片附着到上下文中（详细设计见 [docs/SUMMARY-IMAGE.md](docs/SUMMARY-IMAGE.md)）：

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

## 许可

[Apache License 2.0](LICENSE)。
