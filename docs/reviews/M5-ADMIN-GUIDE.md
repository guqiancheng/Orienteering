# M5-ADMIN-GUIDE 独立检验报告（R1）

## 基本信息

- **任务 ID**：`M5-ADMIN-GUIDE`（管理员使用指南完善与定稿）
- **轮次**：`R1`
- **结论**：**PASS**（0 严重 / 0 一般 / 3 建议，不阻断合入）
- **工作树**：`C:/Users/Administrator/.codex/worktrees/m5-admin-guide/Orienteering`
- **分支**：`codex/m5-admin-guide`
- **基准提交**：`d8714b09a541ddd67f2ba640f5f48805984ce0af`
- **被检开发提交**：`96bb23b91cb857bcd9898efbfa301d0f015d445b`
- **前轮报告**：无
- **独立性说明**：本检验会话仅在前序阶段做过只读审视与方案建议，未参与任何代码/文档写入，与开发提交 `96bb23b`（`Agent: Codex`）保持严格同轮独立。

---

## 1. 授权路径与仓库状态核查

- `git status --short --branch`：工作树位于 `codex/m5-admin-guide`，检前完全 clean，无未跟踪临时脚本或构建残留。
- `git rev-parse HEAD`：`96bb23b91cb857bcd9898efbfa301d0f015d445b`，与固定开发提交一致。
- `git diff --name-status d8714b09..96bb23b9` 共 20 个文件：
  - `M README.md`：仅第 7 行将 `[管理员使用指南（初稿）]` 更新为 `[管理员使用指南]`，未触碰其他行。
  - `M docs/user-guides/admin.md`：正式定稿。
  - `A docs/user-guides/images/admin/01-web-login.png` ～ `18-web-history-detail.png`：18 张隔离演示截图与标注。
- **结论**：全部变更严格落在 `M5-ADMIN-GUIDE` 授权路径内，未修改 `scripts/seed_demo.py`、前后端业务代码、`docs/TASKS.csv` 或 `docs/TASKS.xlsx`。

---

## 2. 指南内容与界面一致性核查

对照 `master` 最新实现（`client/src/web/`、`client/src/mobile/pages/admin/`、`server/app/api/admin_events.py`、`server/app/api/event_admin.py`、`README.md`、`docs/user-guides/player.md`）逐节核查 [admin.md](file:///C:/Users/Administrator/.codex/worktrees/m5-admin-guide/Orienteering/docs/user-guides/admin.md)：

1. **顶部与结构**：原初稿声明、过渡说明与原第 15 节补拍清单均已清理；新增“全流程速览”表，结构精炼且面向非技术赛事管理员，正文已去除裸 HTTP 状态码与后端枚举码。
2. **启动前检查（第 2 节）**：已衔接 `M5-WINDOWS-DEPLOY`（双击 `启动.cmd` 与 README 链接）、明确 `.env` 与 `client/.env.local` 配置分工、`PUBLIC_BASE_URL` 不自动探测局域网 IP、手机端「设置 → 服务器地址」试连及 100% 试印核对。
3. **网页建赛与发布（第 3–5 节）**：
   - 明确网页表单虽提示 4–32 字符，但 App 登录要求 **4–8 位数字 PIN**；
   - 准确说明草稿仅改**赛事名称**时需重新出图、发布后锁定、未报名前可撤回发布；
   - 与 `M5-WEB-PUBLISH` 真实出图、下载、二维码预览与撤回流程一致。
4. **App 现场管理（第 6–11 节）**：
   - 与 `M5-APP-COPY`、`M4-UI-FEEDBACK`、`M4-GATE4-UX`、`M4-GATE4-SCAN` 一致：顶部 5 页签导航与右上角「退出」、登录页「登录赛事管理」、看板手动刷新状态条与 4 个快捷入口、核时大字号身份核对与「清除已处理摘要」、申诉「处理申诉 / 判定申诉成立 / 补跑 OCR」、取回码两步签发与 5 分钟有效期（已核对 `server/app/api/event_admin.py` 第 88 行 `_TAKEOVER_TTL_MS = 5 * 60 * 1000`）、关赛预览六类最新中文名单与刷新过期保护、锁定排行榜并列/核准展示。
5. **网页历史与赛后清理（第 12–14 节）**：明确提示网页管理导航无历史入口需手输 `/history` 及点击进入 `/history/<赛事ID>`；赛后清理强调保留数据库文件与历史榜单；FAQ 覆盖高频排查且修正了 PIN 仅草稿可改口径。

---

## 3. 18 张截图目视与脱敏核查

逐张目视核查 `01-web-login.png` 至 `18-web-history-detail.png`：

- **分辨率与视口**：Web 端 10 张均为 `1440px` 宽（高 `780–1430px`），App 端 8 张均为 `390px` 宽（高 `850–1667px`），清晰无模糊裁切。
- **真实后台非模拟态**：所有页面均为真实隔离后端渲染，无 `VITE_ADMIN_API_MOCK` 或 `VITE_ENABLE_ARTIFACT_MOCK` 黄色模拟横幅；图 05 路线编辑器完整呈现高德标准平面底图及高德标识/审图号。
- **标注与内容对应**：18 张图编号标注与图注、替代文字一一对应，完整覆盖登录、建赛、选点、出图、发布、看板刷新、核时确认、申诉补跑 OCR、取回码、关赛核验阻塞与六类名单、强制关赛、锁榜及网页历史详情。
- **隐私与脱敏**：全部使用 `【演示】` 赛事与虚构演示姓名（`演示·张一`、`演示·林晨` 等）；图 01/03/09 口令与 PIN 掩码；图 08 网页参赛入口地址与报名二维码完全遮蔽；图 13 接管二维码与 6 位取回码完全遮蔽；未泄露真实个人资料、密钥或有效二维码。

---

## 4. 独立轻量验证结果

在工作树执行以下独立核查，全部通过：

1. `git diff --check d8714b09..96bb23b9`：退出码 `0`（无尾随空格或冲突标记）。
2. Python 脚本全量校验 `docs/user-guides/admin.md` 全部 37 处链接/锚点与图片：
   - `MISSING: []`（0 缺失文件）
   - `BAD_ANCHORS: []`（文内锚点、`player.md#8-换机领用`、`README.md` 4 处章节锚点均存在）
   - `IMG_COUNT: 18`（18 张 PNG 全部可读且尺寸合规）
   - `README_ENTRY_OK: True`
   - `STALE_TERMS: []`（无 `初稿`、`待补拍`、`2213d49`、`18476`、`VERIFICATION_IN_PROGRESS`、`EVENT_ENDED`、`INCOMPLETE_UPLOAD`、`AUTO_LOCKED` 残留）
3. 核对 `server/app/api/event_admin.py` 第 88 行与第 120 行：取回码 TTL 5 分钟、PIN 错 5 次锁定 5 分钟与指南一致。

---

## 5. 问题清单

### 严重问题（S）
无。

### 一般问题（G）
无。

### 建议项（T，不阻断合入）

- **T1（轻微文案对齐）**：`docs/user-guides/admin.md` 第 126 行写作 `下滑到「选手记录」`，而实际界面 `client/src/mobile/pages/admin/AdminMonitorPage.tsx` 第 409 行（及图 10 底部可见）区块标题为「**参赛记录**」。后续文档小修时可顺手统一。
- **T2（轻微标注偏移）**：`08-web-published.png` 的 `①` 轻压“赛事码”的“码”字、`15-app-force-end.png` 的 `②` 略微压到第 5 项复选框边缘、`16-app-leaderboard.png` 的 `①` 轻触“已结束”的“束”字；均不影响识别与按图操作，后续复拍时可微调坐标。
- **T3（提交 Trailer 细度）**：开发提交 `96bb23b` Trailer 记为 `Agent: Codex`，未细分实例名；不改写历史，仅作记录。

---

## 6. 主控台合入后同步备忘

- 合入 `master` 后，请主控台按 `AGENTS.md` 文档同步规则更新外部《`D:/Learning _projects/定向越野文档/我的定向越野资料导航.md`》第 8 行的管理员指南入口及相关阅读快照。
