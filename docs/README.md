# 校园定向越野文档导航

[项目首页](../README.md) · [图文展示](SHOWCASE.md) · [第一次办赛](getting-started.md) · [部署与运行](deployment.md)

## 按读者目标选择

| 我是 | 现在要做的事 | 下一步 |
| --- | --- | --- |
| 初次体验者 | [看一场比赛的界面](SHOWCASE.md) | [在电脑上创建草稿](getting-started.md#a-先看看系统) |
| 办赛教师 | [准备第一场比赛](getting-started.md#b-真正举办第一场比赛) | [制图与发布](user-guides/admin.md#5-选点制图出图与发布) |
| 现场裁判 | [看现场进度](user-guides/admin.md#7-现场看板) | [核时](user-guides/admin.md#8-核时)与[关赛](user-guides/admin.md#11-关赛与锁榜) |
| 参赛选手 | [报名与起跑](user-guides/player.md#3-报名加入比赛) | [停表与上传](user-guides/player.md#6-停表弃权与集中上传) |
| 教练 | [建立队员档案](user-guides/admin.md#3a-队员管理与个人战绩) | [查看轨迹与停顿](SHOWCASE.md#从一次停顿看一场比赛) |
| 部署维护者 | [选择运行方式](deployment.md) | [备份升级](deployment.md#备份与升级)与[隐私清理](deployment.md#隐私与不可恢复操作) |
| 开发与测试人员 | [沿三条路线读源码](architecture.md#三条源码阅读路线) | [核对验收要求](testing/v2-acceptance-guide.md) |

## 01 产品与场景

- [首页](../README.md#一场比赛如何完成)按赛前、赛中和赛后串联两端操作。
- [展示页](SHOWCASE.md#适用场景速览)对比两种参赛身份，展示[纸质物料](SHOWCASE.md#赛前制图与纸质物料)和[手机现场](SHOWCASE.md#手机上的比赛现场)。
- [更新记录](../CHANGELOG.md)用于核对版本变化，当前构建方式见下方部署分区。

## 02 首次办赛

[入门指南](getting-started.md)提供两条路线。只体验网页可在创建草稿后停止。
准备发布时先[确定谁需要轨迹](getting-started.md#1-先确定谁需要轨迹)，再[准备比赛现场](getting-started.md#2-准备比赛现场)。

## 03 管理员与教练

[管理员指南](user-guides/admin.md)按实际操作顺序编排。

- 赛前查[角色与凭据](user-guides/admin.md#1-角色与凭据)、[启动前检查](user-guides/admin.md#2-启动前检查)及[建赛与设置](user-guides/admin.md#4-建赛与赛事设置)。
- 赛中查[手机赛事管理](user-guides/admin.md#6-登录-app-赛事管理)、[申诉仲裁](user-guides/admin.md#9-申诉仲裁与补跑-ocr)及[换机签发](user-guides/admin.md#10-换机签发取回码)。
- 赛后查[历史赛事](user-guides/admin.md#12-网页历史赛事)、[复用训练与终榜](SHOWCASE.md#从终榜到下一次训练)及[管理员清理](user-guides/admin.md#13-赛后清理)。

## 04 选手与队员

[选手指南](user-guides/player.md#全流程速览)涵盖两种身份。按现场问题直达对应步骤。

- 赛前与途中 → [服务器地址](user-guides/player.md#2-服务器地址) · [候赛与起表](user-guides/player.md#4-候赛与起表) · [打卡与重拍](user-guides/player.md#5-拍照打卡与重拍)
- 异常与收尾 → [换机领用](user-guides/player.md#8-换机领用) · [确认与申诉](user-guides/player.md#7-成绩对照确认与申诉) · [本机清理](user-guides/player.md#9-赛后清理)

## 05 部署与运维

- [部署指南](deployment.md#环境要求) → [源码启动](deployment.md#源码启动) · [配置与凭据](deployment.md#配置与凭据) · [独立演示数据](deployment.md#演示数据)
- [局域网托管](deployment.md#单端口托管与局域网) · [Windows 私人包](deployment.md#windows-私人部署包) · [公网 HTTPS](deployment.md#公网-https) · [常见问题](deployment.md#常见问题)
- [Android 工程](../client/android/README.md) → [构建与测试](../client/android/README.md#1-构建与测试命令) · [版本配置](../client/android/README.md#2-版本与构建配置) · [权限与硬件](../client/android/README.md#5-权限与可选硬件声明)

## 06 产品规格与设计

| 文档 | 适合查什么 |
| --- | --- |
| [PRD](PRD.md) | [背景与目标](PRD.md#1-背景与目标) · [产品功能规格](PRD.md#3-产品功能规格) · [核心技术约束](PRD.md#4-核心技术约束与架构避坑要求) |
| [DESIGN](DESIGN.md) | [交互与布局](DESIGN.md#交互与布局) · [组件接入](DESIGN.md#组件接入) · [复盘视觉规范](DESIGN.md#v2-布局与复盘视觉规范) |

## 07 架构与实现

- [架构导读](architecture.md#一次比赛的数据流)从一次比赛出发，解释[图片配准](architecture.md#a-图片配准)、[弱网补传](architecture.md#b-弱网补传)、[关赛竞争](architecture.md#c-关赛竞争)、[分析性能](architecture.md#d-分析性能)和[定位验证](architecture.md#e-定位验证)。
- [技术方案](TECH_PLAN.md) → [技术栈](TECH_PLAN.md#1-目录结构与技术栈) · [核心状态机](TECH_PLAN.md#3-核心状态机) · [关键模块](TECH_PLAN.md#4-关键模块设计) · [风险清单](TECH_PLAN.md#7-风险与避坑清单)
- [Android 原生模块](../client/android/README.md#4-核心原生模块)说明移动端与系统能力的衔接。

## 08 验收与证据

- 判断放行条件先读[验收方案](testing/v2-acceptance-guide.md#v2-分时无人值守验收改造方案)，再核对[探针覆盖](testing/v2-acceptance-guide.md#分项探针与覆盖映射)和[报告契约](testing/v2-acceptance-guide.md#分项操作与报告契约)。
- 查用例范围见[门禁参考](testing/v2-gates-reference.md)中的 [PC 场景](testing/v2-gates-reference.md#v2-sim-pc-场景与断言映射)与[设备场景](testing/v2-gates-reference.md#v2-sim-device-场景与断言映射)。
- [G27 与 G28 历史结果](architecture.md#g27-与-g28-的历史证据)只对应记录中的测试批次，不能代替当前候选的正式验收。

## 09 项目治理与内部协作

公开使用与分发请先查看 [MIT 许可证](../LICENSE)和[第三方声明](../THIRD_PARTY_NOTICES.md)。

内部协作入口供参与仓库维护的人员使用。

- [协作规则](../AGENTS.md) · [执行手册](PLAYBOOK.md) · [任务表](TASKS.csv)
- [主控交接](MASTER_CONSOLE_STATE.md) · [流水线规则](RELAY_PIPELINE.md) · [在途状态](relay/STATE.md)
- 接力模板 → [开发派发](templates/relay/01-dev-dispatch.md) · [开发回报](templates/relay/02-dev-report.md) · [独立检验](templates/relay/03-verify.md)
