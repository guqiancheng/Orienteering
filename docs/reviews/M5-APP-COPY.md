# M5-APP-COPY R2 独立检验

**PASS**。R1 三项一般问题均已修复，无严重或一般遗留项。下方 R1 仅为历史记录。

基准 `f440cd9dc871bc666a9c08b7c9dd466ba77e7958` → R1 开发 `2057523c4269b9c18693c3307d7651cca2f90d90` → R1 报告 `a3512ea207f13ff3a30020d41a414ff274f7f541` → R2 开发 `183b4b44013465eb1f15f958882b7d2cc226b30c`。按负责人直接指派及单会话规则提交采纳报告。master 表仍为 R1 开发中，留主控台核实补登。

## 范围与复核

起检时 codex/m5-app-copy 干净，HEAD 与指定开发提交一致。按 master 协作规则、任务表、PLAYBOOK、PRD §3.2–3.3 和 TECH_PLAN §4.5、§5.3 复核。git show 逐提交及 git diff 基准至开发提交检查涉及 17 个授权客户端文件和前轮报告。R2 仅改下列四页，关赛分支只调整提示，未改变接口、并发保护、提交条件、导航或共享契约。以下行号相对 client/src/mobile/pages。

1. 一般，已解决。打开加入页和无参赛记录的设置页，JoinPage.tsx:546、SettingsPage.tsx:304 对应“扫描二维码”“前往加入比赛”，入口测试通过。SettingsPage.tsx:407 空闲态按补充授权恢复“恢复默认”，重置中仍显示进度。
2. 一般，已解决。UploadPage.tsx:198–207、234–235、254–283 分别追踪已起表未停表、已停表无回执、已有回执。依次提示返回打卡页停表、检查网络并保留本机停表时间、显示回执及收件时间，照片缺件另列。
3. 一般，已解决。AdminEndEventPage.tsx:119–155、272–285、337–345。提交旧预览遇版本冲突时清空确认并刷新，成功后保留重新核对名单提示，无内部码。核验中保留等待提示，赛事已结束单独处理。刷新失败时作废确认并标记预览过期，旧请求受令牌保护。
4. T，非阻断。上述版本冲突刷新成功后，337–345 行的提示使用绿色勾号，正文明确关赛未完成。后续可在视觉调整获授权时区分提醒与成功图标。

## 独立验证

在隔离任务工作树 client 下执行一次 `node node_modules/typescript/bin/tsc --noEmit` 通过，`node node_modules/vitest/vitest.mjs run src/mobile/pages/admin tests/unit/race/uploadQueue.test.ts tests/unit/admin-entry/adminEntry.test.tsx` 6 文件 55 项全部通过。基准至开发提交 git diff --check 通过。无服务、数据库或设备写入。停表三态与关赛异常按源码分支复核，未独立运行浏览器或真机验收。

---

# M5-APP-COPY R1 独立检验

**NEEDS_FIX**。以下 3 项为一般问题，阻断合入。

分支 `codex/m5-app-copy`。基准 `f440cd9dc871bc666a9c08b7c9dd466ba77e7958`，开发 `2057523c4269b9c18693c3307d7651cca2f90d90`，前轮报告无。开发提交标记 Codex(Sol)，本轮由负责人直接指派独立检验并按单会话规则提交采纳报告。

1. **一般 · 两项现有入口测试失败。** `client/tests/unit/admin-entry/adminEntry.test.tsx:57,89` 分别要求“扫描二维码”和“前往加入比赛”。开发提交于 `client/src/mobile/pages/JoinPage.tsx:546` 和 `client/src/mobile/pages/SettingsPage.tsx:304` 改为“扫描赛事二维码”和“去报名”。运行下方定向命令可复现。可在授权页面恢复现有断言对应的名称。若保留新名称并修改独立测试文件，先取得路径授权。
2. **一般 · 尚未停表被表述为未收到回执。** `client/src/mobile/pages/UploadPage.tsx:198–207` 在本机尚未停表时进入 `!race.localStopped` 分支，却显示“本机未收到停表回执”。以本机已起表且未停表的记录打开上传页可对应此分支。此时还没有回执请求，选手需要返回打卡页停表。请分别说明本机未停表与本机已停表、等待服务器回执。依据 PRD §3.2 和 TECH_PLAN §4.5。
3. **一般 · 关赛常规告警仍显示内部错误码。** `client/src/mobile/pages/admin/AdminEndEventPage.tsx:272` 把 `admin/api.ts:232,236` 拼接的错误码直接放进告警正文。关赛预览后由另一操作更新版本，再提交旧预览，可进入非核验中的 409 冲突分支。依据任务目标和 TECH_PLAN §5.3，页面应提示刷新预览并重新核对名单，诊断码留在详情。若修改共享错误格式化文件，先取得路径授权。

## 范围和验证

- 从主目录 master 读取协作规则、任务表及交接模板。固定提交直接以指定基准为父提交，检验开始时工作树 clean。逐提交和完整差异检查覆盖 17 个授权文件。`git diff --check` 通过。未发现 API、共享契约、状态机、导航、业务逻辑、视觉布局或指南变更。关赛版本检查、核验与补跑拒关仍由既有逻辑执行。
- 按 PRD §3.2–3.3 和 TECH_PLAN §3、§4.5、§5.2–5.3 核对选手与管理员按钮、状态、异常、空态、权限和辅助功能标签。抽查起表、停表、确认成绩、核时、申诉、接管与关赛的身份和后果。姓名和参赛号来自当前会话或对应服务端记录，操作对象和身份字段未改动。
- 在任务工作树 client 运行独立的无服务验证。 `node node_modules/typescript/bin/tsc --noEmit` 通过。 `node node_modules/vitest/vitest.mjs run src/mobile/pages/admin tests/unit/race/uploadQueue.test.ts tests/unit/admin-entry/adminEntry.test.tsx` 共 6 文件 55 项，53 项通过、2 项失败。问题 2、3 由代码分支追踪复核。未启动服务或连接数据库，未占用人工验收端口和数据根。本轮未重跑浏览器模拟，真机关键流程仍待验证。
