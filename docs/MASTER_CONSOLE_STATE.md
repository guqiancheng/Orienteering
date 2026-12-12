# 主控台运行交接记录

仅当前主控台在 master 维护；任务状态、授权、分支、提交及采纳报告以 TASKS.csv 和 Git 为准。本文件仅保存无法由 Git 推导的运行现场。每次接管、环境变化、验收推进或裁决发生后更新并提交；以下是观察记录，接手须复核进程、设备及端口，不照搬旧 PID。

## 当前持有人与切换依据

- 负责人已指定的当前主控台：Codex 主控台会话；本轮实际维护者 Codex(Sol)。会话标识：`01a26420-eff5-7322-8ae8-f2b67f758b8d`，本机 local。
- 2026-12-12（UTC+8），负责人批准主控台本地接管治理及会话标题规范，描述允许必要英文，合计不超过25字符。以后明确说“你现在是主控台”的会话更新本节持有人，无需二次确认。
- 当前重点：先完成治理；随后等待管理员入口补丁独立检验、用户批准合入及最新调试包真机复验，再续 GATE-4。本文件不构成合入批准。

## 在途执行者与协作注意

- `ENG-WT-CLEANUP`：负责人已转发开发指令；实际接收会话标识未知，不推测模型归属。2026-12-12只读观察到其任务工作树暂存了脚本、测试和主控台 skill。未取得交付提交，勿根据等待时间判无人执行。
- 本轮治理仅修改 AGENTS.md、PLAYBOOK.md 和本记录，不并行改写 `.trae/skills/orienteering-master-console/SKILL.md`。清理任务按原授权完成；其合入时核对最新 AGENTS.md，保留本轮入口和标题规则，不用旧 skill 长口令覆盖本轮规则。
- `M4-GATE4-ENTRY`：观察到开发提交 Trailer 自记 CC(DeepSeek)，实际会话标识未知；提交、轮次和检验进度从分支与任务表核对。独立检验保留，未获用户明确批准不得合入。已有开发提交不代表可以重复派发开发。

## GATE-4 真机现场（暂停于管理员入口）

- 手机 ADB 序列号：`8ef364e5`，设备型号 `25128PNA1C`。SDK ADB：`C:/Users/Administrator/AppData/Local/Android/Sdk/platform-tools/adb.exe`。
- 已安装包代码来自 `98a49f9`，包 SHA256 为 `F5DEC770CEC027FED4DDE815660670743DED7C8B13C291038348C84C202C5147`；13:05:36安装。尚不含后续管理员入口补丁。重建调试包后须更新本节，不用版本名1.0判断是否为新包。
- 用户已经按要求自行清除旧应用数据并设置服务器；最后截图停在选手报名页，已查询到 GATE4A，尚未指导其报名。不要让用户为进入管理员页创建选手记录。
- 独立后端：`http://127.0.0.1:18340`；手机服务器设置同地址，通过 ADB reverse 连接。最近健康检查正常；启动进程由当前会话终端维持，终端会话ID不是跨平台恢复依据。
- 数据根：`C:/Users/Administrator/.codex/gate4-evidence/runtime/data`；SQLite：该目录下 `app.db`。应用签名密钥由该目录 `.app_secret_key` 保存，勿打印或提交。运行时若丢失该文件，不得悄悄生成新密钥导致旧令牌失效。
- 恢复既有环境：先检查端口占用及启动命令，不重复启动或杀掉未知进程；仅在服务确实已停止时，在仓库 `server` 目录执行：

```powershell
$env:DATA_DIR='C:/Users/Administrator/.codex/gate4-evidence/runtime/data'
$env:DATABASE_URL='sqlite:///C:/Users/Administrator/.codex/gate4-evidence/runtime/data/app.db'
$env:PUBLIC_BASE_URL='http://127.0.0.1:18340'
.venv/Scripts/python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 18340
```

- 连接恢复：`adb -s 8ef364e5 reverse tcp:18340 tcp:18340`（使用上面的完整ADB路径）；验证 `/health`、赛事查询及手机设置。不要修改 GATE-3 的18330服务或复用它的数据库。
- 预置测试赛事码：`GATE4A`，event_id=1。演示PIN及样例清单仅从本地 `C:/Users/Administrator/.codex/gate4-evidence/scenarios.json` 读取。G401核时批准、G402最终驳回、G403申诉与OCR、G404接管、G405强制关赛待核时、G406普通成绩；均是专用预置样例，不冒充真实完赛数据。禁止重新播种覆盖用户后续操作。
- 已有预检证据：同目录 `preflight.json`。真实管理员接口及照片访问正常；待核时确认返409 CLOCK_REVIEW_PENDING。尚未完成手机管理员操作验收，也未完成关赛/补跑并发及接管实测。
- 下一步：入口补丁通过独立检验且获批合入后，重建安装调试包；用户从可见入口进入管理员登录，再逐项验收核时批准/驳回、仲裁与补跑、接管与旧令牌失效、核验或补跑时拒关，以及强制关赛显式待核时处置。每步保存证据并更新停点；Gate最终通过仍须负责人明确确认。

## 构建与旧证据

- JDK：`C:/Users/Administrator/.jdks/ms-21.0.10`；ANDROID_HOME：`C:/Users/Administrator/AppData/Local/Android/Sdk`。在 `client` 设置上述环境后运行 `pnpm run build:mobile`、`pnpm exec cap sync android`，在 `client/android` 运行 `gradlew.bat assembleDebug`。包位于 `client/android/app/build/outputs/apk/debug/app-debug.apk`；安装前确认手机未进行拍摄或上传，是否保留数据按当前验收需求判断并说明，禁止默认清空所有轮次数据。
- GATE-3 已通过，证据目录：`C:/Users/Administrator/.codex/gate3-evidence/g303-camera-r2/`，核心文件 `receipt-photo-time-verification.json`。该设备旧数据已由用户清除，服务器与文件证据保留。
- 历史残留：`C:/Users/Administrator/.codex/worktrees/m3-gate3-camera/Orienteering` 为清理任务回归样本；分支及worktree注册已注销。暂不清理原样本，按该任务授权只读盘点并先在副本验证。
- 用户上传附件 `.codex-attachments/` 为未跟踪内容，不属于业务开发遗留；保留，不暂存或清理。
- 远程WebView调试曾对19222/19223端口尝试转发，HTTP连接超时，未能进入管理员页。后续不要把调试绕过入口当作产品可达性通过证据；如需清理旧转发先检查归属。

## 决策与其他遗留入口

- 目前无已获批但尚未登记的合入决定。重型测试延期至M5-1、GATE-5前完成的裁决已在任务表登记。
- Web产物接线的artifactMock遗留、选手过渡mock归属，以及历史独立性备注，逐项读取TASKS.csv对应行；不得依据本文件自行关闭或扩大授权。M1-2境外边界按负责人已明确的中国大陆使用范围保留历史备注，不自动派发境外修复。
- 新会话若无法访问外部证据目录，明确标注缺失并从已有Git登记核对，勿将路径存在与否或旧记录文字当作验证成功。
