# M4-GATE4-SCAN R2 独立检验

结论：**PASS**。严重问题 0 项，一般问题 0 项；T 级建议 3 项，不阻断合入。

- 分支：`codex/m4-gate4-scan`
- 基准：`d93365a0f0f5f6cf88891cbef6e7683ea7a903a4`
- 开发：`1a59f4fcec75058eb8d2f7388ba4fd1fd6dc520e`
- 前轮报告：`68a97e3b86824793c11201299ae0ba8533922c00`（R1，NEEDS_FIX）
- 提交链：`252051a`（R1 开发）→ `68a97e3`（R1 报告）→ `1a59f4f`（R2 修复）。检验前工作树 clean，HEAD 等于固定开发提交。

## R1 阻断项闭环核对

R1 一般问题 1：启动成功后的终止型帧错误被回调吞掉，页面停留在无画面的「正在扫描」。R2 修复核对如下：

- `client/src/mobile/native/scanner.ts:128-140`：解码回调补回 `err` 参数；有结果走 `onDecoded`，无结果且错误可重试时静默进入下一帧。
- `client/src/mobile/native/scanner.ts:85-107`：`isRetryableDecodeError` 先按 `instanceof` 匹配 NotFound/Checksum/Format 三类，再按 `name` 回退匹配三个类的 `kind` 常量。与 `@zxing/browser` 解码循环源码行为一致：仅这三类进入下一帧，其余异常走 finalize 回调并 `disposeMediaStream` + 清理 video 源。运行时实测三类异常的 `name` 与 `kind` 均等于类名，回退分支不会把普通未命中误判为终止。
- `client/src/mobile/native/scanner.ts:135-139`：终止型帧错误置 `stopped = true` 并只调用一次 `onError`，不再调 `controls.stop()`。核对正确：ZXing 终止路径已自行释放视频流，重复 stop 无意义；`stopped` 标记同时拦截后续迟到回调。
- `client/src/mobile/native/scanner.ts:146-152`：`stop()` 以 `stopped` 守卫，终止后用户关闭弹窗不会二次 stop；页面关闭重开走全新 `startQrVideoScan`，状态重置。
- 页面错误入口未改动（`JoinPage.tsx:364`、`SettingsPage.tsx:144`）：`onError` 置「相机不可用。请检查相机权限，或关闭后手动输入 6 位取回码。」role=alert，替换「正在扫描」，cancelled 守卫拦截迟到回调。R1 要求的「显示失败 + 手输途径 + 释放相机 + 可重开」四项均满足。
- 回归覆盖：`client/src/mobile/native/scanner.test.ts:115` 可重试用例改用真实异常实例并覆盖三类及名称匹配；`:135` 新增启动成功后终止型帧错误只上报一次、不调 `controls.stop`、后续 `handle.stop()` 亦不重复 stop 的用例。`client/tests/unit/qr-scanner/scanMount.browser.mjs:74` 新增 `frameFailureRecovery`，`:130`（报名页）与 `:151`（接管页）各回归一项：注入帧错误后出现相机不可用提示、视频轨 ended、关闭重开恢复预览。

## 范围、契约与并发

- 基准到开发累计 7 个开发文件（R1 七文件；R2 三文件均在其内），加 R1 检验报告后全链 diff 共 8 文件。逐提交与整体 diff 核对，全部位于 master 任务表 M4-GATE4-SCAN 行授权路径内。R2 仅改 `scanner.ts`、`scanner.test.ts`、`scanMount.browser.mjs` 三文件。
- 无后端、共享契约（models/schemas/schema.d.ts/domain）、Android 代码、AndroidManifest、依赖与锁文件、任务表变更。
- 对照 PRD 纯 JS 解码与 TECH_PLAN 报名/接管双入口要求：权限仍由原生桥处理，ZXing 保持纯 JS；报名码解析、手输入口、领用 API 行为未触碰。
- 并发核对：权限请求共用在途 Promise 结束后清空（`scanner.ts:57-69`）；`stopped` 标记对回调与 stop 双向守卫，终止型错误只上报一次；关闭后迟到回调由页面失效标记拦截。领用请求、消费与令牌轮换未修改。
- 独立性：本检验会话未参与 R1/R2 开发。R2 开发提交 Agent Trailer 为 Trae(DeepSeek)；R1 报告已记录实际开发者归属与任务表登记不一致事项，仍交主控台按实际归属登记。

## 验证（隔离环境，各执行一次）

- 环境：后端 18474，`DATA_DIR` 与 `DATABASE_URL` 指向 `C:/Users/Administrator/.codex/tmp/m4-gate4-scan-runtime/data`（独立快照），`PUBLIC_BASE_URL=http://127.0.0.1:18474`，health 200；前端隔离 Vite 15474（代理 18474，接口浏览器拦截），验证后已停；QR 展示 HTTP 18480 仅供真机实拍。全程未使用 18340 及其数据根，GATE4C/410 数据未触碰。
- `pnpm typecheck` 通过。
- `pnpm exec vitest run src/mobile/native/scanner.test.ts src/mobile/native/native.test.ts tests/unit/admin-entry/adminEntry.test.tsx` 通过，3 文件 38 项（R1 为 37 项，R2 净增 1 项）。
- `node tests/unit/qr-scanner/scanMount.browser.mjs` 通过，9 项（R1 为 7 项，R2 净增 2 项帧错误恢复回归）。
- `gradlew.bat assembleDebug` 通过（本机 Android Studio JBR + Android SDK）。
- `git diff --check` 通过。

## 人工真机验证（小米 12 Ultra，ca3b0b06）

- 安装包：设备已装 R2 调试包，SHA-256 `25FCA9D616C8ECD1857DC32FF0C58333C9F025FA02C7988BC4529618702F36E7`，拉回比对与工作树产物一致。保存地址备份后切 18474（备份 `device-backup-r2.json`，原值 18340），reverse 含 18474。
- 拒绝路径（R1 遗留 USER_FIXED 拒绝态下先行核对）：CDP 核 `checkPermissions` 返回 denied、`requestPermissions` 返回 denied 正常不挂起；点「扫描接管二维码」后出现 role=alert「相机不可用。请检查相机权限，或关闭后手动输入 6 位取回码。」，video `hasStream:false`。fail-closed 表现正常；此前「无提示仅黑屏」的口述与该证据不符，实为拒绝态下的预期弹窗。
- 负责人按指导在 MIUI 手动允许相机后，adb 核 `android.permission.CAMERA: granted=true`。
- 确认①：手机对非二维码画面停留约 10 秒，负责人报告无误报「相机不可用」，取景持续正常。
- 确认②：电脑浏览器打开 `http://127.0.0.1:18480/qr-2-takeover-large.png`，手机实拍后自动填入取回码 **769771**；截屏留证 `r2-device-confirm2.png`（输入框 769771、无红色错误、保存地址 18474）；18480 服务日志记录 19:23:56 该 PNG 被请求。未点击领用（码已过期，仅验证识别）。
- 不要求真机复现注入的帧错误；终止型路径由上述隔离回归覆盖。
- 收尾：force-stop 后按备份恢复保存地址为 18340 并 run-as 核对；移除 reverse 18474 与 forward 19274，仅保留 reverse 18340；停止 18474 后端与 18480 QR 服务。

## T 级建议（不阻断）

1. `scanner.ts:101-106` 名称回退可改用 `getKind()`/构造器 `kind` 取值，抗混淆压缩改类名；当前仅「依赖解析出两份库」假设场景有意义，运行时 name 与 kind 一致，现状可接受。
2. master 任务表 M4-GATE4-SCAN 行仍登记开发中/R1 且未记开发 commit，属登记滞后；交主控台核查补登（含实际开发归属），检验者不改任务表。
3. R1 拒绝测试遗留的 USER_FIXED 权限态使本轮真机首测混淆；建议真机检验流程在轮次开始前重置应用权限态或先核 `dumpsys` 权限状态。
