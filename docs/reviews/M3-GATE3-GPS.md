# M3-GATE3-GPS R1 独立检验报告

- 结论：PASS（0 严重 / 0 一般 / 2 建议）
- 基准：b797ca6e9a97f0ae404a31fe7b60aad39619af85
- 开发提交：620c2c2672f8927625b4cacc8117e4a2f2489c78；前轮报告：无
- 单一开发提交，变更仅涉及授权的 RacePage.tsx、location.ts、native.test.ts；无共享契约或任务表变更。检验前分支 HEAD 与开发提交一致，工作区 clean。开发 Trailer 标识 Trae(DeepSeek)，本会话独立检验。

## 检验结果

对照基准内 PRD §3、TECH_PLAN §4.5、任务表及开发 diff：活动赛事起表后申请前台定位并启动共享监听；离开或停表释放；权限拒绝和定位失败不阻断确认，保留 OCR 兜底。检查并发权限请求去重、监听操作串行化及启动中停止的释放路径，未发现阻断问题。确认时仍使用既有最近有效定位采集路径。无共享数据/API 契约变化。

- T1（建议）`client/src/mobile/pages/RacePage.tsx:154`：新增测试直接调用 session，未渲染页面验证起表、停表和卸载接线。复现方式：查看本次测试变更及 effect；建议补充页面级生命周期验证。
- T2（建议）`client/src/mobile/native/location.ts:304`：曾拒绝权限后，`prompt-with-rationale` 不再主动弹窗；选手需通过系统设置重新授权，当前页面无引导。复现：首次拒绝后重新进入打卡页；建议提供权限恢复提示或交互，继续保留 OCR 兜底。

## 验证

- 在系统临时目录解包固定开发提交进行隔离验证，不连接赛事数据或服务；使用现有依赖：`pnpm typecheck` 通过；`pnpm exec vitest run src/mobile/native/native.test.ts tests/unit/race`：6 文件、76 用例通过。
- `git diff --check b797ca6e9a97f0ae404a31fe7b60aad39619af85 620c2c2672f8927625b4cacc8117e4a2f2489c78` 通过。
- 未进行 Android 真机验证；权限弹窗、户外定位及相机回收后监听恢复须由 GATE-3 真机复验确认，本报告不代替人工 Gate。
