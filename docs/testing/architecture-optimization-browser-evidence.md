# 架构优化浏览器与归档对照证据记录

- **任务**：`ARCH-BROWSER-EVIDENCE` / R1（开发）
- **基准与候选**：优化前基线 `7d7dc88dd70f54ca9d3e7343993e52adbb73339f`；当前候选 `2090cbd`（经 `git diff --stat 94ce73a 2090cbd` 核实，产品与测试代码与 R3 候选 `94ce73a6416fa5bd5d0aeb4bc1296d299845aa17` 完全一致，仅 `docs/MASTER_CONSOLE_STATE.md`、`docs/TASKS.csv` 与 `docs/testing/architecture-optimization-regression.md` 有差异）。
- **结论状态**：**部分补证完成，仍有未完成项**，`formal_signoff=false`，不替代任何正式 Gate 或批准合入。
- **执行环境**：Windows 11、Node `v24.9.0`、Google Chrome（`C:\Program Files\Google\Chrome\Application\chrome.exe`，headless + CDP）、`C:/Users/Administrator/.codex/tmp/arch-browser-evidence/`（仓库外隔离目录，未触碰真实数据或凭据）。

## 1. Web 首屏实际请求清单、压缩字节与加载耗时对照（真实 Chrome CDP）

使用 Node 24 脚本 `C:/Users/Administrator/.codex/tmp/arch-browser-evidence/cdp_first_screen.mjs` 通过 Chrome DevTools Protocol（`Network.enable` / `Page.enable` / `Runtime.enable`）分别加载仓库外预构建静态产物 `C:/Users/Administrator/.codex/tmp/arch-regression-r3/7d7dc88/client/dist-web` 与 `.../94ce73a/client/dist-web`（本地 HTTP 服务开启 `gzip` level 6，独立临时 user-data-dir）。

| 指标 | 基线 `7d7dc88` | 候选 `94ce73a` (`2090cbd`) | 差异 |
| --- | --- | --- | --- |
| 请求数 | 9 | 9 | 0 |
| 原始总字节 (`rawBytes`) | `833,765 B` | `833,765 B` | `0 B` |
| 压缩传输字节 (`encodedDataLength`) | `253,969 B` | `253,994 B` | `+25 B` |
| `DOMContentLoaded` (`dclMs`) | `30 ms` | `27 ms` | `-3 ms`（本地环回噪声内） |
| `load` (`loadMs`) | `30 ms` | `27 ms` | `-3 ms`（本地环回噪声内） |
| 端到端等待 (`wallMs`) | `445 ms` | `437 ms` | `-8 ms` |
| `#root` 渲染字符数 | `2330` | `2330` | `0` |
| 页面标题 | `Orienteering 校园定向越野` | `Orienteering 校园定向越野` | 一致 |

**主要静态资源对照（逐项）**：

| 资源路径 | 基线 raw / gzip | 候选 raw / gzip | 差异 |
| --- | --- | --- | --- |
| `/` (`index.html`) | `498 / 560 B` | `498 / 561 B` | `+1 B` gzip |
| `/assets/index-D7RnSo4t.css` | `45,524 / 9,791 B` | `45,524 / 9,791 B` | `0 B` |
| `/assets/index-*.js` | `145,839 / 47,483 B` | `145,839 / 47,483 B` | `0 B` |
| `/assets/routes-44NYzI70.css` | `21,917 / 4,748 B` | `21,917 / 4,748 B` | `0 B` |
| `/assets/routes-*.js` | `617,995 / 189,147 B` | `617,995 / 189,167 B` | `+20 B` gzip |

**限制说明**：本次为**静态 SPA 外壳（未登录、无后端 API）**实测；`/api/v1/admin/events` 与 `/favicon.ico` 在静态服务下回退为 `index.html`。**登录态后端联调的首屏 API 请求清单与真实交互 TTI（Long Task / FID / INP）尚未补测**。

## 2. 真实浏览器 GPX 导入成功/失败保留场景

- 代码差异核实（`git diff --stat 7d7dc88 2090cbd -- server/ client/`）：GPX 仅涉及将解析函数从 `client/src/web/map-studio/paperEngine.ts` 提取至 `client/src/web/map-studio/parseGpx.ts`；场景状态管理、撤销/重做栈与 `exporters.ts` 均无代码变更。
- 已有证据：R3 已使用 jsdom + 真实 `DOMParser` 直接验证回退前后多段轨迹、航点默认名、包围盒与空文档/坏坐标/非法 XML 错误语义（`rb-f3e85df-gpx.log`，`2 passed`）。
- **未完成项**：**真实浏览器内带完整 MapStudio UI 状态的 GPX 导入成功/失败保留端到端演练（点序、航点、撤销/重做、失败不污染原场景）**尚未在本轮执行，需在启动隔离后端与完整登录态的浏览器自动化用例中补齐。

## 3. 服务端产物 ZIP/XML/PNG 归档归一化对照与旧客户端持久状态回读

- **服务端产物类型核查**：检索 `server/app/api/*.py` 确认服务端仅在 `admin_artifacts.py` 渲染并下载 PNG/PDF 产物（`player_map.png`、`player_map.pdf`、`staff_map.png`、`staff_map.pdf`、`control_cards.pdf`、`join_qr.png`），**不存在服务端 ZIP 或 XML 归档导出接口**；GPX/XML/ZIP 导出均位于客户端 `client/src/web/map-studio/exporters.ts`（相对基线 `7d7dc88` **零改动**）。
- **PNG 归档对照（承接 R3）**：R3 已完成 `POST /poster` 像素级对照，基线与候选均为 `200`、`1080×1876 RGB`、`141,640 B`、像素 SHA-256 `d08a5ad540a818e5c7bfd2800f33d564180d7d9cdf134a2c18cdf86d1cd63e63`（EQUAL）。
- **旧客户端持久状态回读**：相对基线 `7d7dc88`，`server/app/models.py`、`schemas.py`、数据库迁移与 `client/src/shared/api/schema.d.ts` 均**零改动**，无持久状态结构变更。
- **未完成项**：未在隔离环境中运行真实后端 + PDF/ZIP/XML 全产物导出与旧版客户端真实存储快照回读端到端用例。

## 4. 未完成项汇总与阻断声明

1. 登录态真实后端联调下的 Web 首屏 API 请求清单与真实交互 TTI（Long Task / INP）。
2. 真实浏览器内完整 MapStudio UI 状态下的 GPX 导入成功/失败保留演练（点序、航点、撤销/重做、失败不污染原场景）。
3. 隔离真实后端下完整产物 PDF/PNG 及客户端 ZIP/XML 导出归档归一化与旧版客户端持久状态快照回读。
4. 既有多轮阻断项（前端 `webUiPrimitives.test.tsx` 悬停断言、后端 Ruff 13 项、Android `kotlin-bom-1.8.22.pom` 校验失败）不在本任务授权范围内，维持未关闭。

**说明**：本报告仅记录脱敏结果与如实边界；临时脚本与浏览器配置位于仓库外 `C:/Users/Administrator/.codex/tmp/arch-browser-evidence/`，未在任务 worktree 残留任何临时文件。
