# AI Act enforcement tracker

一个面向 EU AI Act 的 source-backed tracker 和看板。它把欧委会 AI Office、成员国市场监管机关和 EDPS / EU institutions 分开呈现，并把事项动作拆成：正式调查、整改 / 纠正措施、处罚 / 决定、指南 / 实施。

## 范围边界

- 只有明确以 AI Act 为主要法律基础的事项才计入 AI Act KPI。
- 涉及 AI 的 GDPR、消费者保护、DMA、DSA 事项保留在“排除项 / 相邻制度”中，不算 AI Act 执法。
- 信息请求、事故报告审查和实施说明不会自动被写成违法认定、整改或处罚。
- 事项同时保留来源发布日期、事件日期、日期依据、证据等级和原始链接。

当前 seed 集包含欧委会官方框架/目录记录、AI Office 的信息请求 / 严重事件复核事项，以及德国 Bundesnetzagentur 的 AI Act 实施角色和投诉入口。后者是监管基础设施说明，不是个案调查、整改或处罚。2026-10-12 AI Office frontier-model 事项保留在调查动作大类下，但细分为“信息请求 / 严重事件复核”，因此不计入正式调查 KPI；官方材料没有公开收件方、违法认定、整改或处罚。当前没有公开可核验的成员国个案调查、整改或处罚记录；成员国目录行是覆盖边界，不是穷尽式案件发现。

## 本地运行

```bash
npm ci
npm run dev -- --host 127.0.0.1
```

生产构建和本地预览：

```bash
npm run build
npm run preview -- --host 127.0.0.1
```

## 数据与验证

来源清单在 `src/data/source-registry.json`，自动发现入口在 `src/data/discovery-registry.json`；自动事项、来源和规则审核记录分别写入 `src/data/auto-matters.json`、`src/data/auto-sources.json`、`src/data/auto-editorial-review.json`。刷新脚本把逐来源状态写入 `src/data/source-snapshot.json`。快照保留 HTTP 状态、内容类型、标题、SHA-256 内容哈希、上次哈希、检查时间和错误信息；内容变化会被记录，且不会删除既有事项。

```bash
npm run ingest:data -- --allow-failures --max-items 30
npm run refresh:data -- --allow-failures --retries 2 --retry-delay-ms 500
npm run validate:data
npm test -- --run
npm run build
```

`npm run check` 会按同样顺序执行数据校验、完整测试、生产构建和构建产物 smoke test。刷新器对 429、5xx 和网络异常自动退避重试，默认最多 4 个来源并发，并把失败、尝试次数、`Retry-After` 和内容变化信息保存在来源快照；网络不可用时可用 `--fixture` 配合自定义 manifest 做离线刷新测试。正式刷新只允许 HTTPS 官方来源。人工 seed 的审核记录位于 `src/data/editorial-review.json`；自动事项的审核记录由确定性规则引擎生成，只有 `verified` Matter 进入看板和 KPI。

## 自动刷新与部署

- `.github/workflows/refresh-data.yml` 每日发现和抓取欧委会 AI Office、成员国市场监管机关的官方页面，也支持手动触发；通过确定性规则自动识别 AI Act 事项、区分动作类型、排除 GDPR / 消费者保护 / DMA / DSA，并直接提交生成数据到 `main`。
- 自动发布有硬闸门：仅 HTTPS 官方同域来源、必须有明确 AI Act 法律信号、必须有标题和发布日期；信息请求不会升级为正式调查，失败抓取不会删除既有记录。规则不确定或不满足门槛的文章会被丢弃并记录为 rejected，不进入 KPI。
- `.github/workflows/ci.yml` 在 push / pull request 上执行校验、测试和构建。
- `.github/workflows/deploy-pages.yml` 提供 GitHub Pages 的手动 / `main` 分支部署；仓库设置中的 Pages 来源需选择 GitHub Actions。
- `netlify.toml` 将 `dist` 作为静态站点目录，并为 React 路由提供 SPA fallback。

部署前先将工作区推送到目标 GitHub 仓库。Netlify 可直接导入该仓库，构建命令为 `npm run build`、发布目录为 `dist`；GitHub Pages 则在仓库 Settings → Pages 中选择 GitHub Actions，然后运行 `Deploy to GitHub Pages` workflow。

详细的来源准入、失败处理、自动摄取和发布步骤见 [`docs/operations.md`](docs/operations.md)。
