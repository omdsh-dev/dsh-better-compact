# AGENTS.md — dsh-better-compact

DSH 压缩 companion、engine、设置页与诊断插件。版本与依赖以 `package.json` 为准。

## 常用命令

- `pnpm typecheck` — TypeScript 检查
- `pnpm build` — tsdown 构建 `lib/index.js`、`lib/engine.js`、`lib/client.js`
- `pnpm test` — 构建并运行单测
- `pnpm smoke` — 运行冒烟验证

## 规则

- **summaryImage 真字体验图**：修改 `summaryImage` 渲染（字号、页边距、颜色、排版等）后，必须用真实渲染器 `renderSummaryImages` + `@betteroffice/fonts-cjk` 中的 `NotoSansSC-Regular.otf`（与 `FONT_SHA256` 一致）出图供人工确认；`tests/fixtures/NotoSansSC-subset.otf` 仅作离线单测边界，不代表真实渲染效果。
- **测试边界**：客户端测试沿用 `@testing-library/react` + jsdom。
- **产物与许可**：与主仓及其他子仓统一，不向 Git 提交 `lib/`；保留 `LICENSE`。

## 文档目录

- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — 压缩架构与实现细节
- [docs/SUMMARY-IMAGE.md](docs/SUMMARY-IMAGE.md) — 摘要图片渲染与字体说明
- [README.md](README.md) — 安装与配置说明
- 主仓共享规范：`docs/UI-KIT.md`（UI/文案术语表）、`docs/RELEASE.md`（多仓发版）
