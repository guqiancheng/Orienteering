# M4-GATE4-SCAN R1 独立检验

结论：**NEEDS_FIX**。一般问题 1 项，阻断合入。

- 分支：`codex/m4-gate4-scan`
- 基准：`d93365a0f0f5f6cf88891cbef6e7683ea7a903a4`
- 开发：`252051a271498fb24dcbca312b2aa2749392a088`
- 前轮报告：无

## 一般问题 1：取景帧读取失败后仍显示正在扫描

位置：`client/src/mobile/native/scanner.ts:103`；报名页错误入口 `client/src/mobile/pages/JoinPage.tsx:364`，接管页错误入口 `client/src/mobile/pages/SettingsPage.tsx:144`。

ZXing 的持续解码回调同时传递结果和帧错误。未识别、校验和错误、格式错误会进入下一帧；其他异常会终止解码并释放视频流。R1 的回调在无结果时直接返回，吞掉了这两类错误。外层 catch 只能处理启动 Promise 的拒绝，无法处理启动后的帧异常。用户留在无画面的「正在扫描」状态，得不到关闭重开或转手输的错误提示。

复现：用隔离 Edge 假摄像头分别打开 `/join` 和 `/settings` 扫码。等待弹窗 video 实际出画面，再让该 video 的 canvas drawImage 抛出 InvalidStateError。两页均观察到原视频轨进入 ended，弹窗仍显示「正在扫描」，且无 alert。此复现注入帧错误，未验证小米设备是否会自然产生同一个异常。

预期：正常解码未命中继续扫描且无告警。不可重试帧异常应通过现有错误回调显示失败和手输途径，释放相机，关闭后能重开。补充覆盖启动成功后发生终止型帧错误的回归验证。

## 范围、契约与并发

- 工作树检验前 clean。基准到开发仅 1 个提交。逐提交及整体 diff 均核对，7 个文件位于 master 任务表授权范围，页面差异只触及扫码。无任务表、后端、共享类型或接口契约变更。
- 对照 PRD 的纯 JS 解码要求与 TECH_PLAN 的报名、接管及双包要求。R1 由原生桥处理权限，ZXing 保持纯 JS；报名码地址解析、两类手输入口及领用 API 行为均保留。
- 同时发起权限检查共用在途 Promise，结束后清空。关闭后迟到的扫码回调由页面失效标记拦截，迟到的控制句柄会停止。领用请求、消费与令牌轮换未修改。
- 负责人确认实际开发者为 Trae（GLM 5.4）。master 任务表和主控台登记为 Codex(Sol)，开发提交的 Agent Trailer 为 Trae(DeepSeek)，交主控台按实际归属登记。检验会话未参与开发。

## 验证

- `pnpm typecheck` 通过。
- `pnpm exec vitest run src/mobile/native/scanner.test.ts src/mobile/native/native.test.ts tests/unit/admin-entry/adminEntry.test.tsx` 通过，3 文件 37 项。
- `node tests/unit/qr-scanner/scanMount.browser.mjs` 通过，7 项。本机 Edge 使用 `127.0.0.1:15474` 的隔离 Vite，代理目标 18474；相关接口由浏览器拦截。另执行上述帧错误定向复现。验证后已停止前端。
- `gradlew.bat compileDebugJavaWithJavac` 通过，使用本机 Android Studio JBR 和 Android SDK。
- `git diff --check` 通过。

## 人工真机验证

- 小米 12 Ultra 安装包 SHA-256 与工作树现有调试 APK 一致。设备配置备份后切至 `127.0.0.1:18474`，核对应用保存地址与 ADB reverse。后端使用任务 SQLite 的独立检验快照。未使用 18340。
- 允许：负责人从未授权状态打开接管扫码，确认出现系统弹窗。允许后实拍接管二维码，自动填入 6 位取回码。未点击领用。
- 报名：实拍报名二维码后显示 ADFRVJ，隔离后端记录对应赛事查询返回 200。未提交报名。
- 取消、拒绝：负责人确认两项均已操作。随附报名扫码截图显示取景框静态播放图标、无实时预览，并提示相机不可用和手输赛事码。单张截图未标注对应哪一次，无法分别从截图确认两项的界面表现。
- 已逐项核对设备配置恢复，移除 18474 临时转发并停止检验服务。
