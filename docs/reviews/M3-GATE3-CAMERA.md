# M3-GATE3-CAMERA / R1 独立检验

结论：**NEEDS_FIX：0 严重 / 1 一般**。本会话为直接指定的采纳报告作者，与开发会话独立；实际执行者 Codex，Trailer 使用检验角色 Codex(Astra)。

## 对象与范围

- 基准：873d3db10bc05718a534753f5416a40b5bff2f54。
- 固定开发：d91207eef948c655c0318d6fbd83d56f29416c56；前轮报告无。
- feat/M3-gate3-camera，开始时 HEAD 精确一致，暂存、未暂存、未跟踪均为空。
- 已读取 master 最新 AGENTS.md、TASKS.csv、PLAYBOOK.md；依据指定分支 PRD 拍照流程、TECH_PLAN §4.5 和 §6.3。
- git log/show/diff 核对全部提交：基准后仅一个开发提交，修改 cameraRecovery.ts、cameraRecovery.test.ts、capture.test.ts 三个授权文件。routes.tsx 仅只读核对，capture.ts 无改动，无依赖、Android、共享契约或任务表变更。PendingCaptureLike 是本地恢复接口，可选 photoFile 与现有类型兼容。

## G1 一般：旧恢复事件晚到可污染新拍摄

位置：client/src/mobile/native/cameraRecovery.ts:86–96、108；关联既有 capture.ts 中 installRaceCameraRecovery 的 getPendingCapture 与 reconcileDanglingPendingCapture。

根因：事件到达时读取当前 pending，仅通过 photoFile 判断陈旧/重复。启动自愈清除旧 pending 后，新拍摄在等待相机返回期间同样没有 photoFile，旧事件因而被当作新拍摄结果。恢复事件没有 attemptId，也没有启动恢复资格或代际约束。

隔离复现：在开发新增的 cold-start describe 内使用其辅助函数追加以下用例：

```ts
const restarted = await restartedWithDanglingPending();
const persistSpy = mockPersistedPhoto();
const recovery = await installRaceCameraRecovery({
  store: restarted.store, flush: restarted.flush, ready: restarted.ready,
});
await recovery.reconcileDangling(); // 旧 attempt-2 被清除
const fresh = restarted.store.getState().reserveCapture(1, clock(1500));
await restarted.flush(); // 新 attempt-r1，等待新相机结果
for (const listener of appMock.listeners) listener({
  pluginId: 'Camera', methodName: 'getPhoto', success: true,
  data: { path: 'file:///cache/old.jpg', format: 'jpeg' },
} as AppRestoredResult);
await recovery.whenSettled();
expect(persistSpy).not.toHaveBeenCalled(); // 失败
```

实测 persistCheckpointPhoto 收到 old.jpg 和新 attempt-r1，调用一次。旧照片会按新尝试落盘并进入 confirm；同理旧取消事件会走 onDiscarded 清掉新 pending。重复事件跨越原 pending 确认及下一次拍摄，也有相同边界。现有晚到测试先发旧事件、再 beginCapture，未覆盖这一交错。

影响：后续拍摄可能被旧照片或旧取消事件污染。根因在既有事件时读取当前 pending 设计，本轮新增防护未闭环，属于本轮明确要求核查的晚到/重复边界，阻断合入。

修复方向（待审批，仅建议）：限制冷启动恢复可处理的原 pending 身份/资格，明确 reconcile 完成后的旧事件策略，禁止将旧事件绑定到后来 reserve 的 pending；补充旧成功/取消/重复事件与新拍摄交错用例。若须保留晚到照片，需明确归属与保存策略；扩权或共享契约变更须另行授权。

## 屏障源码证据与六类结果

本地依赖源码：@capacitor/android 6.2.4、@capacitor/core 6.2.4、@capacitor/app 6.0.3。

Bridge.java:815–854 将插件调用依序 post 到同一 taskHandler（CapacitorPlugins HandlerThread）。Plugin.java:732 addListener 为 RETURN_NONE，addEventListener 同步执行 sendRetainedArgumentsForEvent，逐个 resolve 保留事件；AppPlugin.java:103 getState 同步 resolve。MessageHandler.java:101–144 中两者使用相同回复通道：现代通道依序 postMessage，legacy 通道在同一 WebView 队列 post evaluateJavascript。故 addListener 执行时已保留的重放事件，先于 getState 回复到 JS 并 enqueue，reconcile 随后进入同一串行链；链会等待照片异步落盘，不要求 install 本身等待落盘完成。

此屏障保证已保留事件的重放顺序，不保证未来才产生的事件先到；getState 失败被吞掉，不能视作所有恢复事件均已完成。

| 情况 | 核查结果 |
| --- | --- |
| 成功 | 保留重放先入链，原 attempt 落盘并恢复 confirm；不新增尝试、不提前解锁，确认后才完成尝试 |
| 取消 | 清除原 pending，保持当前点，可再拍；晚到取消污染新 pending 见 G1 |
| 晚到 | 当前无 pending 时忽略、不收录照片；新 pending 已建立时发生 G1，不能宣称所有晚到都安全或不丢照片 |
| 无事件 | reconcile 清除无照片 pending，可继续拍摄；已落盘 pending 保留 |
| 重复 | 同一已 staged pending 的重复被忽略，仅落盘一次；跨新 pending 边界见 G1 |
| 落盘失败 | persistPhoto 失败时丢弃 pending、可重拍；既有 stageRecoveredCapture 在记录 flush 失败时清理照片。失败策略为丢弃本次拍摄，不是保存照片重试保证 |

## 独立验证

登记用途：固定开发提交相机恢复轻量验证。隔离路径 %TEMP%/orienteering-camera-r1-review，由 git archive 导出固定提交 client/fixtures，仅复用依赖；内存 storage，不连接数据库、不启服务、无端口、无真实照片。补充用例仅在副本。

- 一次 pnpm vitest run tests/unit/race/：原有 **59/59 通过**，补充 G1 **1/1 失败**，总计 59 passed / 1 failed；精确观察 old.jpg 被传给 attempt-r1。
- pnpm exec tsc --noEmit：首次副本漏 fixtures 导致 geo_cases.json 缺失；补齐固定提交 fixtures 后退出码 0。未重复运行单测。
- git diff --check 873d3db d91207e 通过；报告 git diff --check 通过。
- 无界面变更，无截图；未跑重型、APK 构建或真机。GATE-3 真机复验仍待人工执行。

仅提交本报告，未改业务或任务表，不授权修复或合入。验证副本清理命令被自动审批以 blocked by policy 拒绝，未删除；副本暂留上述临时目录，不运行服务。