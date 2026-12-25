<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/hero-dark.svg">
    <img src="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/hero-light.svg" width="100%" alt="dsh-better-compact — 压缩透明可控，复用 KV 缓存">
  </picture>
</p>

<h1 align="center">dsh-better-compact</h1>

<p align="center">
  <strong>透明可控的 DSH 上下文压缩：6 种模式（默认 <code>handoff</code>）、思考等级继承与实时诊断。</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-better-compact"><img src="https://img.shields.io/npm/v/dsh-better-compact.svg" alt="npm 版本"></a>
  <a href="LICENSE"><img alt="Apache-2.0" src="https://img.shields.io/github/license/omdsh-dev/dsh-better-compact?color=blue"></a>
  <a href="package.json"><img alt="DSH 0.3.x" src="https://img.shields.io/badge/DSH-0.3.x-B86207"></a>
  <a href="https://github.com/omdsh-dev/dsh-better-dsh"><img alt="Part of Better DSH" src="https://img.shields.io/badge/part%20of-dsh--better--dsh-246FA3"></a>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#六种压缩模式">压缩模式</a> ·
  <a href="#关键配置">关键配置</a> ·
  <a href="#许可与致谢">许可与致谢</a>
</p>

> [!TIP]
> 本插件是 **[Better DSH](https://github.com/omdsh-dev/dsh-better-dsh)**（`dsh-better-dsh`）套装的一部分：支持单独安装，但**更推荐直接安装完整套装**（请勿同时显式添加两者）。

## 快速开始

```sh
# 推荐：安装 Better DSH 全家桶（已包含本插件与工程预设）
dsh plugin --profile <profile> add dsh-better-dsh

# 或仅单独安装本插件
dsh plugin --profile <profile> add dsh-better-compact
```

> 安装或升级后请**重启对应 profile**；适配 **DSH `0.3.x`**，发布包已含预构建产物。

## 六种压缩模式

读入范围（整段 / 前段）与生成方式（单次 / Sidechat）正交组合，默认 `handoff` 最大化复用 KV 缓存。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/modes-dark.svg">
    <img src="https://raw.githubusercontent.com/omdsh-dev/dsh-better-compact/main/docs/assets/modes-light.svg" width="100%" alt="dsh-better-compact 六种压缩模式与增强能力">
  </picture>
</p>

| 模式 | 读入范围 | 压缩后消息顺序 | 核心特性 |
| --- | --- | --- | --- |
| **`handoff`**（默认） | 整段当前历史 | `recent` → `SUMMARY_PREFIX` + 摘要 | 最大化命中 KV 缓存，末尾追加交接摘要 |
| **`pre-handoff`** | 保留尾部之前 | `SUMMARY_PREFIX` + 摘要 → `recent` | 经典前置摘要布局 |
| **`agentic-handoff`** | Sidechat 整段 fork | `recent` → `SUMMARY_PREFIX` + 摘要 | `tools.guard` 锁定写 `handoff_v{n}.md`，未写回退 `handoff` |
| **`agentic-pre-handoff`** | Sidechat 前段 fork | `SUMMARY_PREFIX` + 摘要 → `recent` | 同上，分叉在尾部之前，未写回退 `pre-handoff` |
| **`native`** | 宿主原生行为 | 宿主原生行为 | 原样透传原生摘要器，保留预算与诊断 |
| **`custom`** | `customPlacement` | `customPlacement` | 自定义提示词、`customGenerator` 与 `customSummaryPrefix` |

## 关键配置

| 分组 | 关键配置项 | 默认值 | 说明 |
| --- | --- | --- | --- |
| **容量预算** | `auto` / `thresholdRatio` / `retainRatio` / `headroomTokens` | `true` / `0.8` / `0.16` / `65536` | 设置页可视化拖拽调节阈值、保留区与余量 |
| **压缩模式** | `mode` | `handoff` | 切换 6 种策略；旧 `goal` 自动映射为 `handoff` |
| **自定义组合** | `customPrompt` / `customPlacement` / `customGenerator` / `customSummaryPrefix` | 空 / `handoff` / `oneshot` / 空 | 提示词支持 `{{handoffPath}}` 等变量，前缀留空用 `SUMMARY_PREFIX` |
| **模型与思考** | `summarizationProvider` / `summarizationModel` / `reasoningEffort` | 跟随会话 | 留空时继承当前模型与思考等级（保 KV 缓存）；换模型时用目标默认值 |
| **图片检查点** | `summaryImage` | `false` | 全部 5 种增强模式可用，固定 Noto Sans SC 字体（见 [docs/SUMMARY-IMAGE.md](docs/SUMMARY-IMAGE.md)） |

<details>
<summary><strong>行为边界与高级说明</strong></summary>

- **Agentic 护栏**：Sidechat 使用内存 fork 且不调用 `tools.restrict`（保工具 schema 与 KV 缓存）；`tools.guard` 仅放行 `$DSH_HOME/cache/better-compact/handoffs/<session_id>/handoff_v{n}.md`；第 10 / 12 步催促并限时中止，未写文件自动降级为单次模式。
- **精简校验**：摘要仅校验非空文本（无五段标题硬校验、无自动权威状态注入、无正则密钥脱敏、手动 `/compact` 提交后不自动续跑）。
- **生效时机**：配置保存后需**重载 profile** 使运行中引擎更新快照；`/better-compact/api/inspect` 提供只读诊断。
</details>

<details>
<summary><strong>开发与测试</strong></summary>

```sh
npm install && node scripts/link-dsh-types.mjs   # 安装依赖并关联本地 DSH 类型
npm run typecheck && npm run build && npm test   # 检查、构建与单测
npm run font:fetch                               # 可选：预取图片检查点字体
npm run smoke                                    # 真实 DSH 宿主冒烟
```

详细实现见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) · 图片排版见 [docs/SUMMARY-IMAGE.md](docs/SUMMARY-IMAGE.md)。
</details>

## 许可与致谢

[Apache License 2.0](LICENSE)。第三方归属见 [third-party/NOTICE](third-party/NOTICE)：**OpenAI Codex**（`openai/codex`，Apache-2.0）、**mattpocock/skills**（MIT）、**DeepSeek Harness**（`@deepseek-ai/*`，MIT）与 **Noto Sans SC**（`@betteroffice/fonts-cjk@0.4.2`，OFL-1.1，按需下载不随包分发）。
