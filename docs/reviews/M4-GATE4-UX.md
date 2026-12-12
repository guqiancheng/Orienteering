# M4-GATE4-UX / R1 独立检验报告

结论：**NEEDS_FIX（0 严重 / 1 一般 / 3 建议）**。核时列表部分符合验收反馈要求：已处理记录以折叠摘要留在原位，确认框新增“本次处理的参赛者”姓名与参赛号，提交按 run_id 绑定，取消后在途提交的成功与失败回写均正确。关赛部分的自动刷新误报已消除，但**修复不完整**：关赛提交在途时点“取消”再点“刷新”，晚到的预览响应仍会在成功提示旁重现失败提示，或让已结束赛事重新显示关赛快照与可用的“强制关赛”按钮（G1，浏览器已复现）。建议补一处闸门并加回归场景后复检。

## 固定输入与范围

- 任务 `M4-GATE4-UX` / `R1`；分支 `codex/m4-gate4-ux`；worktree `C:/Users/Administrator/.codex/worktrees/m4-gate4-ux/Orienteering`。
- 基准：任务表登记 `d9408a71df657afd974062bd7f0a8eb4755b0880`（与 `git merge-base master codex/m4-gate4-ux` 一致）；本次指令给出的续做起点为 WIP 快照 `4f4cad0a945e1570b71e5f76496b1a9d98f5222e`。固定开发提交 `d7366f4f45876ffae91e679facb5daf4fdd44663`；前轮报告 无。
- 核验开始与结束时任务分支 HEAD 均为 `d7366f4`，`git status --short` 为空（仅忽略项 `client/node_modules/`）。
- 区间 `d9408a7..d7366f4` 共 2 个提交，已逐提交 `git show` 并核对净差异 `d9408a7..d7366f4`：
  - `4f4cad0`（WIP 快照，Role: Docs，主控台整理原执行者在途改动，仅 `AdminClockReviewsPage.tsx`，+221/−102，自记未验证）。
  - `d7366f4`（开发交付，Trailer `Task: M4-GATE4-UX` / `Round: R1` / `Agent: Trae(DeepSeek)` / `Role: Dev`，4 文件 +136/−11）。
- 路径与授权完全一致（任务表“允许修改的文件范围”）：`client/src/mobile/pages/admin/AdminClockReviewsPage.tsx`、`AdminEndEventPage.tsx`、`clockReviewFlow.browser.mjs`（新增）、`endEventFlow.browser.mjs`（仅新增本任务回归场景，另为支持该场景给两条路由桩增加 `ended` / `succeed` 开关，默认值下原 7 个场景语义不变）。未改共享契约（`schema.d.ts`、`models.py`、`schemas.py`）、路由、鉴权、任务表或依赖；`git diff --check d9408a7 d7366f4` 通过。
- 需求依据：`docs/MASTER_CONSOLE_STATE.md:36`（G405 误操作源于处理后列表自动上移，建议保留已处理折叠摘要、突出姓名及参赛号）与 `:38`（`AdminEndEventPage.tsx` 提交成功后仍 `await load()`，`end-preview` 对 ENDED 返回错误，成功页残留失败提示）；PRD §待核时与仲裁、TECH_PLAN §5.3 关赛规则。服务端 `event_admin.py:751` 对非 PUBLISHED 赛事抛 `EVENT_NOT_PUBLISHED`，与本修复假设一致。
- 独立性：开发提交由另一会话（Trae / DeepSeek）完成；本会话为新核验会话（Trae / GLM-5.4），未参与开发与 WIP 整理，同轮未写入业务文件。

## 逐项核查

1. **WIP 遗留问题已修正**（`AdminClockReviewsPage.tsx`）。快照中重复嵌套的 `<Card key=…>` 开标签已删除（现 `:312` 单层）；`openDraft(run, …)` 的未定义引用改为 `entry.run`（`:368`、`:372`）；`mergeEntries` 中 `latest.get(entry.run_id)` 改为 `latest.get(entry.run.run_id)`（`:59`）。续做未推倒重写，保留了快照的 `mergeEntries`、`ProcessedReviewRow`、`draftRunRef` / `inFlightRef` 与确认区。

2. **列表位移防护**（`AdminClockReviewsPage.tsx:51-67`、`:69-91`、`:294-307`）。已处理记录以 `processed` 标记保留在 `entries` 原位置，刷新时 `mergeEntries` 无条件保留已处理项，未处理项按服务端最新数据原位更新，新记录追加在末尾；“清除摘要”可显式移除。服务端 `list_clock_reviews` 只返回待核时记录且核时裁决为终态（`event_admin.py:641-647`、`:675-681`），因此本地摘要与服务端状态不会冲突。核时页在途提交与刷新并发时，晚到的列表响应不会使已处理项回退或移位。

3. **提交绑定与防重复**（`AdminClockReviewsPage.tsx:152-155`、`:170-233`）。`draftRunRef` 记录对话框当前绑定的 run_id，提交结果只在该 run_id 仍为当前对话框时回写；对话框已关闭或已切换到其他记录时，成功不关闭当前对话框，失败写入页面级错误而非重新弹出旧对话框。`inFlightRef` 按 run_id 拦截在途重复提交，`finally` 中释放。

4. **确认区**（`AdminClockReviewsPage.tsx:427-435`）。批准与驳回对话框顶部固定显示“本次处理的参赛者”及姓名、参赛号，对应验收反馈“突出姓名及参赛号”。驳回仍强制填写原因，未改动。

5. **关赛成功后不再刷新**（`AdminEndEventPage.tsx:109-110`、`:123-124`、`:234-244`、`:267`）。成功后 `endedRef` 置位并清空预览、过期标记与错误，`load` 入口在 `endedRef` 置位后直接返回，刷新按钮在已有结果时禁用。原有自动刷新路径的误报已消除（见验证 2）。

6. **`load` 的闸门只覆盖“成功之后发起”的刷新，不覆盖“成功之前已在途”的刷新**（`AdminEndEventPage.tsx:121-151`）。`endedRef` 仅在 `await fetchEndEventPreview` 之前检查；响应返回后的成功分支（`:133-137`）与失败分支（`:140-144`）只比较 `loadTokenRef`，不检查赛事是否已结束。提交期间对话框“取消”仍可用（共享 `Dialog` 的取消按钮不随 `submitting` 禁用，`shared/ui/index.tsx:53`；Esc 与点击遮罩同理），关闭后“刷新”按钮可点击（`:267` 仅受 `loading` 与 `result` 约束）。由此形成 G1。

7. **测试**。`clockReviewFlow.browser.mjs` 覆盖摘要留原位、顺序不变、对话框绑定所点记录、请求序列正确；`endEventFlow.browser.mjs:42-49` 覆盖成功后不再请求预览、无错误提示、快照与强制关赛按钮消失。两条脚本均未覆盖“提交在途时取消并刷新”的并发路径（G1）；核时脚本断言的是文本顺序而非位置（T1），且未实际触发重复提交（T2）。

## 独立验证（隔离轻量，一次执行）

1. **静态**：`pnpm typecheck` 退出码 0；`pnpm test` 20 文件 179 用例全部通过；`git diff --check` 通过。

2. **开发方浏览器回归**：在 worktree 以 `vite --mode mobile` 启动隔离服务（`127.0.0.1:15462`，代理目标指向未占用的 `18462`，API 全部由脚本路由桩模拟，未连接任何数据库或验收环境），`REVIEW_URL` 指向完整页面地址运行：
   - `clockReviewFlow.browser.mjs` → PASS。
   - `endEventFlow.browser.mjs` → PASS（8 个场景含“成功后无误报”）。
   - 说明：最初两次运行超时是核验者把 `REVIEW_URL` 设为站点根所致（脚本要求完整页面地址），修正参数后通过，与被测代码无关。

3. **关赛并发边界（G1 复现，核验者临时脚本，位于仓库外 `%TEMP%\m4-gate4-ux-review\edge.mjs`）**。视口 390×844，均为真实点击：
   1. 打开强制关赛确认框，勾选并填写说明，点击“确认强制关赛”，挂起关赛请求；
   2. 点击对话框“取消”（提交中仍为可用），对话框关闭；
   3. 点击“刷新关赛预览”，挂起预览请求；
   4. 放行关赛请求返回成功 → 页面显示“赛事已结束，排行榜已锁定。”与“已结束”卡片；
   5. 放行预览请求。
   - 预览返回 `409 EVENT_NOT_PUBLISHED`（服务端此时已 ENDED 的真实行为）：页面同时显示成功提示、“关赛预览刷新失败，已作废当前确认，请刷新成功后重新核对名单。”与错误提示“Event is not published（EVENT_NOT_PUBLISHED）请刷新后重试。”，即本任务要消除的“成功与失败提示同屏”。
   - 预览返回 `200`（请求先于关赛被处理）：已结束赛事重新显示“关赛快照”卡片（状态徽标“进行中”）与可用的“强制关赛”按钮；再次提交会被服务端以 `EVENT_NOT_PUBLISHED` 拒绝，无数据风险，但界面状态错误。
   - 快照：`end-race-409.png`、`end-race-200.png`（同上临时目录）。

4. **核时页边界（同上临时脚本）**：
   - 提交在途时取消对话框，再次对同一条记录打开并确认：未发出第二个请求；原提交完成后新开的对话框被正确关闭。
   - 提交在途时取消对话框，原提交返回 `409`：对话框未被重新弹出，页面显示错误提示。
   - 处理第一条记录后，其后记录的姓名与操作按钮整体上移 260 px（390×844 视口；摘要行高 89 px，原卡片约 349 px）。

5. **未执行**：服务端 pytest（本次无服务端改动）、全量与重型测试、真机及新赛事复验（GATE-4 复验仍待合入后由负责人执行）。

6. **收尾**：隔离服务已停止，端口 15462 已释放；临时脚本与快照均在仓库外，未写入工作区。

## 问题

### 一般（阻断合入）

- **G1 关赛成功后，在途的预览响应仍可造成误报或使关赛快照重现**
  - 位置：`client/src/mobile/pages/admin/AdminEndEventPage.tsx:121-151`（`load` 的响应处理），配合 `:267`（刷新按钮在提交中可点）与共享 `Dialog` 的取消按钮（提交中可点）。
  - 根因：`endedRef` 只在请求发出前检查；`await` 之后的成功与失败分支不检查赛事是否已结束。
  - 复现：见“独立验证”第 3 项，两次均稳定复现。
  - 影响：与本任务修复的真机问题同一表现（成功页残留失败提示），并可能出现已结束赛事仍展示可用的“强制关赛”；需要管理员在提交期间执行“取消”加“刷新”两步操作才触发，较修复前的必现路径概率低，但属于同一缺陷的未覆盖分支。
  - 修复方向（限授权路径，由负责人批准）：在 `load` 的 `await` 之后、成功与失败两个分支中，若 `endedRef.current` 已置位则直接丢弃该响应（或在提交开始时令 `loadTokenRef` 失效）；可选同时让关赛确认框在提交中不可取消。在 `endEventFlow.browser.mjs` 增加上述并发场景，断言成功后无错误提示、无“关赛快照”与“强制关赛”按钮。

### 建议（T 级，不阻断）

- **T1（文案与断言）** 页面提示“未处理记录不会上移”（`AdminClockReviewsPage.tsx:296-298`）与实测不符：处理后其后的记录仍上移约 260 px，只是不再顶到原记录按钮的位置。`clockReviewFlow.browser.mjs:57`、`:81`、`:89` 只断言文本顺序，换行高不固定的布局仍会通过。建议文案改为与实际一致的表述（如“摘要保留在原位置，处理前请在确认框核对姓名与参赛号”），并视需要补一条按钮纵坐标断言。
- **T2（回归覆盖）** `clockReviewFlow.browser.mjs:105` 的通过信息包含“无重复提交”，但脚本按顺序各提交一次，未触发重复点击或“在途时取消再提交”。核验者临时脚本已确认这两条路径行为正确，建议把场景纳入脚本，或调整通过信息的表述。
- **T3（既有行为，非本次引入）** 赛事结束后重新进入关赛页（整页刷新或再次点击导航），页面显示“关赛预览刷新失败…”与 `EVENT_NOT_PUBLISHED` 两条提示，而不是“已结束”状态。本次修复的 `endedRef` 仅存在于内存，无法覆盖该路径。建议负责人决定是否另行立项处理。

## 提请负责人知悉

- 核时列表部分与关赛自动刷新路径符合验收反馈，G1 修复范围小，限于 `AdminEndEventPage.tsx` 与 `endEventFlow.browser.mjs`，不涉及共享契约。
- 本轮仅新增 `docs/reviews/M4-GATE4-UX.md`，未改业务代码与任务表；修复后仍需独立复检、批准合入及新赛事真机复验，GATE-4 在此之前不应判为通过。
