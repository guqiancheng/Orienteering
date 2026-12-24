# 全项目架构与代码优化方案（执行规划定稿）

**先解除服务循环导入，再消除历史详情重复计算。** 两项分别交付、独立检验、获批合入。另列一个测试补正、两个 Web 局部提取任务和一次集成回归。项目继续采用 FastAPI、SQLite、React、TypeScript、Capacitor 与 Android 原生层，保留现有产品行为、视觉及部署方式。

源码基准 `64bdffc`，首版 `956bf5d`，R1 修订 `00a171d`。R2 独立复审结论为 **NEEDS_FIX**，唯一阻断 P1-01 涉及移动范围。本版按负责人授权定稿并生成待开发任务。§7 已收窄 5A、5C 并补齐验收映射，未取得后续独立通过结论。不得用本次文档修订代替独立检验。

**阅读顺序**　[本批任务与依赖](#10-本批任务与依赖) → [首批验收](#4-首批候选的通过条件) → [移动保护范围](#7-移动与-android-的独立证据)。实时状态只认[主控台任务表](../TASKS.csv)。本批仅登记，不派发、不建工作树。

## 1. 实施取舍

| 事项 | 采用的处理 | 停止条件 |
| --- | --- | --- |
| D1 首批 | 1A 是各任务开工前的只读对照。后端顺序为 1B → 2A。其他工作按 §10 独立安排 | 前项尚未合入时不以其分支作为后项基准 |
| D2 受保护范围 | 业务规则、事务、权限、正式赛与训练隔离、契约、数据库和持久化格式只接受等价改动 | 任一行为变化或扩权要求另行裁决，不顺带实施 |
| D3 验收工具 | 保留当前工具。等指定正式批次结束且全部恢复后再评估重构 | 实际取证硬阻断单独上报，不能调整判定放行 |
| D4 性能 | 从实施目标移除两项 20% 假设。首批以可复现缺陷、次数及行为等价验收，另记性能 | 收益落在波动内、代价转移或体验下降时按 §9 停止 |

本批不安排全项目目录重排、全局权限服务、通用退出状态机和大文件按行数拆分。后续删除代码前核查 FastAPI 注册、Alembic 迁移、路由懒加载、Capacitor 插件与脚本动态入口。

## 2. 基线与证据等级

| 范围 | 已知事实 | 仍需证明 |
| --- | --- | --- |
| 服务依赖 | R1 在隔离副本逐进程导入 24 个服务，18 个成功。`analysis`、`athlete_auth`、`event_helpers`、`run_helpers`、`training`、`verification` 失败。`app.api`、`app.main` 可导入 | 解除路由反向依赖后重新逐个导入。没有线上启动故障的证据 |
| 历史详情 | R1 对 [双人 HTTP 用例](../../server/tests/unit/test_web_upgrade_w3_backend.py) 临时计数，一次请求排名 3 次，分段解析 4 次，每人 2 次 | 确认候选的调用次数、快照一致性和真实时延，计数下降不能直接换算耗时 |
| 规模 | 首版跟踪源码统计为 Web 77 文件约 33,470 行、移动端 103 文件约 30,936 行、API 19 文件约 8,532 行、服务 24 文件约 9,522 行 | 行数只帮助定位职责，拆分以独立验证和调用关系为准 |
| 已有验证 | R1 报告记录后端 148 项、前端 20 文件 183 项、验收工具 63 项、轨迹覆盖 22 项通过。类型检查、11 个 PowerShell 脚本解析和锁定工具生成的类型对照通过 | 这些来自原源码基线。未验证重构结果、性能压测、制图浏览器全流程、正式设备分项或签名 APK |

### R2 独立复审核查记录

复审针对 `00a171d`，源码仍为 `64bdffc`。再次复现 6 个服务导入失败和双人历史请求的 3 次排名、4 次分段。双人读快照内记录 1 次 BEGIN，赛事、记录、尝试、点位各 1 次 SELECT。后端选测 **204 通过、1 失败**，另一个按当前校验要求执行的探针通过。前端 24 文件 208 项及类型检查通过，80 个 OpenAPI 路径对应的原序类型零差异，工具验证 63 + 22 项通过，11 个脚本解析通过。均为 R2 报告数据，不能用来签收未来任务。

已知失败为 `server/tests/unit/test_v2_athlete_backend.py::test_delete_athlete_tracks_scoped_and_idempotent`。`05be42f` 后 [删除端点](../../server/app/api/admin_athletes.py) 要求网页管理员再提交 `X-Admin-Password`，旧正例缺失该项仍预期 200。保留失败记录，单独补正测试，不降低权限要求，不把此失败计入 2A 引入的回归。

## 3. 阶段、依赖和可回退范围

以下路径均从仓库根目录起算。表中为**拟议写入上限**，其余路径只读。每一行内标为分开的候选须分别交付。配套测试只改对应行为的断言，复用现有测试无需修改。新增文件必须在派发前逐个定名，不能把模块目录整体作为授权。线上数据、真实设备状态和正式取证目录不作开发试验场。

| 阶段 | 前置条件及拟改范围 | 交付证据与回退单位 |
| --- | --- | --- |
| 1A 固定对照 | 无前置。仓库零写入，在仓库外分别归档实际基准与候选，隔离数据库、数据目录、端口及缓存 | 记录提交、依赖锁、机器、输入摘要、旧客户端版本和本机格式。缺少可重复基线则停止对应比较 |
| 1B 导入 | 1A 后。拟新增 `server/app/errors.py`，修改 `server/app/api/errors.py` 和 `server/app/services/` 下 `athlete_auth.py`、`event_helpers.py`、`run_helpers.py`、`training.py` 的导入。拟新增 `server/tests/unit/test_service_imports.py` | 按 §4.1 验证。异常定义、兼容导出和四处引用一起回退 |
| 2A 请求内复用 | 1B 独立通过并建立新对照后。仅 `server/app/api/event_admin.py` 的历史只读组装及其私有计算函数，配套 `server/tests/unit/test_web_upgrade_w3_backend.py` | 按 §4.2 验证。单独回退组装变化，保留 1B。禁止同时搬迁服务或调整写事务 |
| 2B 图片重复 | 1A 后独立候选。后端仅 `server/app/api/admin_events.py`、`admin_map_library.py` 两个上传入口的错误映射。前端另案限 `client/src/web/pages/ImageMaterialsPanel.tsx` 的预览生命周期 | 比较同一合法、损坏和超限图片的响应及缓存。快速切图再卸载，旧响应不替换当前预览，对象 URL 及时释放。前后端各自回退 |
| 3A 历史提取 | 2A 通过后，限 `server/app/api/event_admin.py` 与拟新增 `server/app/services/event_history.py`。只提取已稳定的只读计算，CSV 和战报各自另审 | 重跑 §4。服务不得反向导入 API。若需要移动 `api/run_splits.py`，先查全部调用方并单独定范围。可退回 2A |
| 3B 权限与写路径 | 3A 后另审。跨路由依赖候选只涉及 `server/app/api/admin_analysis.py` 与 `event_admin.py` 的访问检查。§5 每条写链独立论证，当前均不开放写入 | 先完成角色矩阵和并发对照。不得把权限集中改写、事务调整与历史拆分合并交付 |
| 4A Web 历史 | 1A 后冻结接口和调用边界，可与 2A 并行。限 `client/src/web/pages/HistoryPage.tsx` 中的分段矩阵和雷达计算，新增文件见 §10。展示拆分延期 | §6 验证。保留页面请求控制，按组件或计算函数单独回退 |
| 4B 制图与发布 | 1A 后，先限 `client/src/web/map-studio/paperEngine.ts` 的 GPX 解析与坐标换算，新增文件见 §10。其余几何延期。场景操作和服务端发布须各自另审 | §6 浏览器及产物对照。解析、交互和发布独立回退，缺浏览器证据不推进交互改动 |
| 5 移动与原生 | 1A 后先冻结既有状态样本及恢复方法。5A 限启动恢复与导航，5C 限已封存段解析与上传。按 §7 逐项评审，整条封存链不在范围内。涉及同一退出链或设备的验证串行 | 逐项提交旧态恢复和对应场景证据，任一恢复失败阻断下一项 |
| 6 综合回归 | 汇总 §10 前五项合入后的集成提交。按实际影响核对 `docs/user-guides/admin.md`、`player.md` 和受影响截图，另列具体文档路径 | 在同一集成提交复核兼容、性能和相关场景。定位首个偏差并回退对应候选，重建受影响证据 |
| 独立工具线 | 按 §8 另行裁决、派发和检验。与产品阶段 1–6 无共同写入批次 | 工具单独回退到已核验版本，不能以新判定逻辑为同批产品签收 |

**共用约束。** 以 [AGENTS.md](../../AGENTS.md)、[交接手册](../PLAYBOOK.md) 和 [技术方案 §6.2.1](../TECH_PLAN.md) 为准。每个候选均由开发与独立检验各做一次相关轻量验证。只并行处理读写依赖清楚、写集互斥且运行资源隔离的工作。共用 `event_admin.py`、关赛链、退出恢复链或设备现场的变更串行。

每次交付都核查基准至候选的文件差异、失败反例、旧客户端读写、持久状态和回退结果。意外改动、行为偏差、证据缺失或回退不可用时停止推进。未合入时保留原基准，已合入时由主控台按批准范围以新提交撤回，先处理依赖该改动的后续候选。禁止依靠清库、清除本机状态或改写证据使回退通过。

模型、迁移、`schemas.py`、`domain/` 和关键状态需专项授权。每项公开路由或 OpenAPI 变化当次闭环，按规则包含必要挂载、`server/tests/unit/test_openapi_contract.py` 的对应路由清单与断言，以及隔离环境用锁定工具自动生成的 `client/src/shared/api/schema.d.ts`。禁止手改生成文件。仅并行写冲突或已有同步批次时预定 `API-SYNC` 及组合顺序。

## 4. 首批候选的通过条件

### 4.1 解除服务对路由装配的依赖

四个服务直接导入 [API 错误模块](../../server/app/api/errors.py)，触发 [路由装配](../../server/app/api/__init__.py)，路由再读取尚未完成初始化的服务。拟把唯一的 `ApiError` 类移至无路由依赖的模块，原路径重新导出同一对象。HTTP 响应声明和异常处理器留在原层。保留正常路由挂载，禁止靠预导入改变测试顺序。

1. 在隔离归档的 `server` 下，用同一 Python 解释器枚举 `app/services/*.py`，排除包初始化文件。每个模块各起一个新进程执行 `importlib.import_module`，另起两个进程分别导入 `app.api` 和 `app.main`。保留模块、退出码和异常摘要，要求原 24 个及后续新增服务全部可独立导入，两个入口均成功。
2. 检查两个路径的异常类对象身份相同。经 HTTP 触发未登录、角色不符、资源不存在和状态冲突，对照状态码、业务错误码、消息及详情。服务层不能再经错误模块触发路由注册。
3. 跑契约测试。由两侧 `app.openapi()` 导出 JSON，仅在语义对照副本中按对象键规范化，保留数组顺序。生成类型时必须另用未排序的原始输出，避免声明次序漂移。基准锁定 `openapi-typescript` 7.13.0，临时生成声明仅统一换行后比较，要求无公开差异。

### 4.2 单次历史请求只算一次

在 [历史组装](../../server/app/api/event_admin.py) 的 `_read_snapshot` 内，复用同一份参赛记录。排名保留有序结果和按 `run_id` 查询的映射。每条记录的 [分段解析](../../server/app/api/run_splits.py) 结果仅限本次请求共享，保留 `None`、空字典、部分分段三种语义。禁用进程级缓存。保持 CSV、战报和现场榜单单独调用时的取数范围。

| 输入与动作 | 通过条件 |
| --- | --- |
| 双人用例 `test_history_per_run_splits_reuses_leg_stats_parsing`，临时包装真实排名与解析函数，仅观察不改返回值 | 同一 HTTP 请求排名从 3 次到 1 次，分段从 4 次到 2 次，每人 1 次。第二次请求重新计算。零控制点保留短路 |
| 相同数据快照分别请求基准与候选。包含空赛、并列、核准用时、候赛取消、弃权、旧成绩、无开机信息、缺点和部分有效分段 | 对照完整 JSON、数组次序、空值、有效时长、占用数、分段样本数、均值与配速。不得补零、跨缺点拼段或改变并列次序 |
| 已结束赛事导出全员 CSV，使用中文、引号、换行和公式前缀样本。分别请求含热力图及不含热力图战报 | CSV 逐字节比较含 BOM、转义和列序，检查下载头。只构建全员表。战报比对榜单、计数、图片尺寸和同环境像素，热力图仅按需读取正式赛，均不触发全量历史统计 |
| 读快照期间另一连接提交状态变化，再发新请求 | 同次响应只含一个版本的数据，新请求读取新版本。比对 HTTP 错误、SQL 次数与查询范围，新增按人查询即停止 |

**2A 直接回归清单**　以下节点相对 `server/tests/unit/`。只有第一行允许补充本任务断言。不得以仅跑这些节点宣称整个后端通过。

| 文件 | 复用节点 |
| --- | --- |
| `test_web_upgrade_w3_backend.py` | `test_history_per_run_splits_reuses_leg_stats_parsing` |
| `test_v2_history_backend.py` | `test_history_all_runs_control_stats_and_leg_stats`、`test_history_csv_bom_and_formula_neutralising`、`test_poster_png_rendering_and_no_media_writes`、`test_poster_empty_event_and_pixel_cap` |
| `test_v2_athlete_backend.py` | `test_athlete_personal_history_detail_poster_and_admin_history`、`test_athlete_history_clock_review_projection_matches_admin_history` |

## 5. 赛事事务、身份和数据隔离

### 5.1 事务归属与并发用例

保留 [SQLite 写事务](../../server/app/services/db_locking.py) 的 `BEGIN IMMEDIATE` 和 `expire_all()`。现有路由持有事务，读取需重验的业务状态、判定和写入保持原顺序。只读预览继续显式开启 SQLite 读事务。不得将版本或归属判断提前到取得写锁之前。下表为保护性回归，未授权迁移这些入口。

| 现有事务所有者 | 对照操作与必须保留的结果 |
| --- | --- |
| `get_end_event_preview` / `end_event` | 两连接交错读预览与写停表回执，分别让回执、关赛先提交。核对版本、确认名单、未完赛与缺件计数、最终状态。核验中且版本过旧先报 `VERIFICATION_IN_PROGRESS`，仅过旧报 `STATE_VERSION_MISMATCH`。名单变化不得沿用旧确认。取消报名跳过处置，弃权保留原结果 |
| `submit_clock_review_decision` / `resolve_run_appeal` | 分别对发布中赛事做批准、驳回、重复裁决及关赛后再提交。核对核准用时、并列名次、申诉终态和版本。失败请求不落半份决定 |
| `rerun_attempt_ocr` | 与普通关赛交错运行，两者不能同时按旧状态成功。重复待处理请求不重复推进版本。提交后才入队，队列满仍可扫描恢复，关赛后不回写过时结果 |
| `issue_takeover_code` / `redeem_takeover_code` | 发布中活跃记录，同一请求重复签发、过期兑换、两个设备并发兑换。仅一次消费成功，设备、凭据版本和消费标记同时变更，旧凭据失效 |
| `purge_admin_event_media` | 已结束赛事，部分文件删除后发生存储错误。返回 `500 MEDIA_PURGE_FAILED`，数据库保留待处理键。重试容忍已缺文件，成功后才清照片与位置，再次请求计数为零。底图、图库和其他赛事不变 |

轻量验证从 `test_event_admin.py`、`test_receipts.py` 和 `test_v2_history_backend.py` 选取对应场景。对现有测试缺少的交错顺序补双连接对照，记录每个请求结果及最终库表和文件差异。阶段验收另跑 G27 混排上传，不能替代上述竞态检查。

### 5.2 逐入口冻结权限

在隔离样本中准备两赛事、两账户和五种凭据。每行都测允许身份、其余身份、无凭据、过期或已失效凭据及资源错配。分别用草稿、发布中、已结束、软删除数据记录实际状态码、错误码、响应体与写入结果，保留鉴权和资源查询的先后顺序。发现基准与需求冲突时单独提交裁决，禁止借重构调整权限。

| 入口 | 正例与边界 |
| --- | --- |
| 个人轨迹删除 | 未登录 401。网页管理员缺少或错误的二次校验均返回 `403 ADMIN_PASSWORD_INVALID`，确认无数据变化。正确校验只清目标队员正式与训练轨迹，保留其他队员。重复删除返回零，正确校验后查不存在对象返回 404。只用隔离夹具 |
| 历史详情、全员 CSV、媒体清理 | 网页管理员访问未删除的已结束赛事。未结束报 `409 EVENT_NOT_ENDED`。赛事管理员不得替代网页管理员 |
| 赛事战报 | 网页管理员读取未删除赛事，保留原有状态范围，不附加历史页的结束条件。按需热力图只用 `RACE` |
| 关赛、核时、申诉、补跑、签发 | 同赛事管理员且处于允许写入的发布状态。分别查赛事、参赛记录、照片归属。兑换另验取回码及活跃记录，不能套用签发身份 |
| [原片](../../server/app/api/media.py) | 该参赛记录的选手凭据或同赛事管理员。逐项核对选手换机后旧凭据、跨赛事、照片与记录不匹配、已清理文件。按记录与照片查找，不统一追加赛事状态过滤 |
| [教练分析、段详情、仲裁参考](../../server/app/api/admin_analysis.py) | 分析和段详情限网页管理员。段详情按归属类型及 ID 读取。正式赛仲裁参考另接受同赛事管理员。分析和仲裁参考读取赛事时核查软删除。不得将三者合成同一个权限判断 |
| [训练](../../server/app/api/training.py) | 队员查看开放的已结束课程，详情和战报限本人记录。准备训练区分既有请求重放与停用账号新建。提交及传段使用对应训练上传凭据，验证过期、重复、跨训练和跨账号 |

按 [PRD](../PRD.md) 与 [模型定义](../../server/app/models.py) 保持 `training_runs` 独立。构造同键的正式、训练两类轨迹，分别查询 `RACE`、`TRAINING`、`COMPARE` 和时间范围边界。验证 `run_tracks.owner_type` 与互斥归属列、外键和索引，拒绝双归属及错误归属。训练前后正式榜单、占用容量、媒体计数与赛事战报热力图一致。复用 `test_v2_training_backend.py`、`test_v2_track_upload_pipeline.py` 和 `test_v2_coach_analysis_backend.py`。

## 6. Web、制图与服务端产物

| 独立范围 | 验证入口与观察结果 |
| --- | --- |
| [历史页面](../../client/src/web/pages/HistoryPage.tsx) | 跑 `client/tests/unit/web-history/` 与类型检查。列表筛选后快速切换详情，先发请求最后返回，当前赛事不得被覆盖。比较筛选顺序、排名、全员 CSV、分段 CSV 的 BOM、公式中和与转义，以及战报下载。保持请求标识和卸载保护 |
| [制图引擎](../../client/src/web/map-studio/paperEngine.ts) | 对照多段 GPX、空段、异常坐标与几何边界，比较段序、坐标、错误提示及失败后场景。纯解析不写场景。`client/tests/unit/map-studio/exporters.test.ts` 只证明已覆盖的导出行为 |
| 场景、撤销与导出 | 通过浏览器实际导入、编辑、撤销、重做、重组图层，比较对象顺序和坐标。导出白底 PNG、SVG、`.omap`，核查临时路线对象过滤、保存为底图及重新加载。已有 `exporters.ts` 继续复用 |
| 服务端出图与发布 | 独立核对 `ONLINE` 与 `IMAGE` 的纸面比例、双版产物、ZIP 内容和发布前置条件。生成期间改版，旧任务不得覆盖新版。复用 `server/tests/unit/test_artifact_revision.py`，不能用浏览器截图替代后端断言 |

**4A**　将 `buildSplitMatrix`、`buildMistakeRadar` 及必要的私有计算、类型与常量移入 `historySplits.ts`，保留原页面导出供既有调用方复用。检查最少样本数、失误比例边界、缺段、零均值、最快并列和指定选手。除跨赛事切换外，模拟同一场旧 GET 跨过训练开关写入、媒体清理或刷新，核查请求编号、写入代际和活动写入数。两类 CSV 各按原有公式前缀规则建样本，禁止顺带统一。复用 `historyRequestGate.test.ts`、`analysisAthlete.test.tsx` 和 `polishRound2.test.tsx`。

**4B**　`parseGpxText` 当前读取 `this.mapScale` 并使用 Paper.js 的点和矩形，提取时显式传入尺度与必要构造能力。比较多段轨迹、仅路线点、仅航点、不同尺度、无效首点、后续坏点、空文档与错误 XML。逐项比较坐标、段序、航点默认名和包围盒。保留场景写入、对象身份、选中状态及撤销历史。浏览器至少核对导入成功、导入失败保留原场景和坐标显示，解析单测不能替代该证据。

底图规范化已由 `server/app/services/storage.py` 共享。2B 如无可观察的重复风险可取消。通用下载、格式化等也只在各调用方的权限、缓存、错误和清理时机一致时提取。

## 7. 移动与 Android 的独立证据

**本批不派发移动改动。** R2 P1-01 的处理是限定写入责任。5A 只处理启动恢复与导航，5C 只处理已封存段的解析与上传。下面入口用于复审和未来回归，不能据此扩大白名单。路径基于 `client/src/mobile/`，原生文件另列。

### 7.1 启动与退出

5A 将来只可评估 [routes.tsx](../../client/src/mobile/routes.tsx) 的 `createPlayerRuntime`、重试视图和路由选择。保持应用已保存的服务器配置 → 续办未完成清理 → 启动补发调度 → 等待状态恢复 → 初始化队列与相机恢复的顺序。清理失败停在重试页，状态恢复失败保持只读，禁止复活旧会话。所有按钮、凭据写入、清理和补发所有者均只读。

| 正常入口及所有者 | 观察状态和恢复结果 | 对照场景 |
| --- | --- | --- |
| 返主页，`pages/LobbyPage.tsx`、`pages/ResultPage.tsx` → [exitFlow.ts](../../client/src/mobile/pages/exitFlow.ts) 的 `returnToMemberHub` | 等候中或材料已完整且记录未关闭时保留续用凭据，不发退赛通知。记录已关闭或材料未齐时按原条件处理。核对返回主页与本人历史 | S02 M07–M09、D02 M08/M09 |
| 退出比赛，`pages/SettingsPage.tsx` → `exitCurrentRunFromPage` → `race/exitRun.ts` | 按 `RACE_LEAVE` 和当时参赛阶段对照通知、照片及本地状态。断网后原归属补发，不重复改变结果 | S02、D03 M10/M11 |
| 退出训练，`pages/TrainingExitButton.tsx` → `training/cleanup.ts` 的 `cleanupTrainingLocal` | 按 `TRAINING_LEAVE` 处理训练记录与确认归属的文件。恢复后正式赛和其他账户数据不变 | S06、D06 |
| 注销，`pages/SettingsPage.tsx` → `logoutMemberMode` | `MEMBER_LOGOUT` 清队员会话及活跃参赛凭据，返回报名入口。保留按人隔离的历史和设备级待补发，其他账户不可见本人历史 | S02、D02 M08/M09 |
| 换服务器，`pages/SettingsPage.tsx` → `session/playerSession.ts` 的 `saveServerUrl` | 保存或重置地址，更新请求目标、刷新当前队员状态。检查待补发退避与服务器归属，旧响应不得清新会话 | 设置页与队列定向回归，另对照 D02、D03 的身份与补发证据。两项不替代切服测试 |

5B 正式赛只评估 [exitRun.ts](../../client/src/mobile/race/exitRun.ts) 与 `race/exitNotifyQueue.ts`。显式 `scope` 路径先原子持久化 `pending_cleanup` 和 `pendingNotify`，幂等入队后按归属补发、清理，完成才删除标记。逐个在写标记、入队、删文件期间中断并冷启，验证不丢通知、不误删、可继续。保留无 `scope` 的 v1.4 调用分支和旧日志读取兼容，分别测直接调用与页面调用。训练清理另案只评估 `training/cleanup.ts`，无法确认归属时保留文件并核查隔离。按上表分别回归，5A 与 5B 串行。

### 7.2 已封存段与原生录制

| 边界 | 写入归属与不可变输出 | 通过条件 |
| --- | --- | --- |
| 5C 已封存段 | 仅评估 `race/trackSegments.ts` 的已关闭段解析、打包与 `race/trackUploadQueue.ts` 的已封存上传分支。保留既有待封存回调、运行中上传和会话判定，冻结 [trackRecorder.ts](../../client/src/mobile/race/trackRecorder.ts) | 原文件字节、段键、归属和预期清单不变。验证失败重试、上传确认持久化后清理、迟到响应丢弃。S03/D02 M12–M14 验接管、分段与旧机停传，D05 F10–F12/F20 验冷启、旧段及回放，D03 F21 验迟到轨迹不改变冻结成绩。共享解析还要对照 S06/D06 |
| 正式赛封存，只读 | `pages/RacePage.tsx` 停表和上传队列补封均调用 `stopAndSealMemberTrackRecording`。停服务、未发布文件处理、`trackSealPending` 和冻结段键由录制编排与比赛状态负责 | 离线停表、停服失败、未发布段和冷启补封均保留旧段与可恢复状态。禁止把封存判断搬到上传队列。完整重构另案覆盖 D02、D03/F21、D05 |
| 训练封存，只读 | `pages/TrainingRunPage.tsx`、`pages/TrainingUploadPage.tsx` 和 `training/submission.ts` 调用 `stopAndSealTrainingTrackRecording`，由训练调用方处理 `sealPending`、文件和键 | S06/D06 对照停表、提交重试、训练独立封存及零媒体，正式成绩和容量不变。训练开关关闭后分测禁止新准备与既有记录继续提交 |
| 5D 原生写入 | 仅评估 `client/android/app/src/main/java/com/orienteering/app/TrackSegmentWriter.java`。服务、插件、控制器及停止顺序只读 | G17/G18 定向单测，D04 锁屏、D05 重启。核查停服后刷盘关句柄、孤立 `.ndjson.active` 恢复、过期点过滤及新段追加不覆盖旧段。权限相关另验 D01/D06 |

**回退前提**　保存旧版自然生成的待清理、待补发、未发布、已封存和待上传样本。以隔离副本分别验证候选续办与旧版本回读，核对会话、服务器、设备归属和文件清单。涉及完整封存或交互写入时须另列真实调用端、所有者、格式与测试路径重新审查。5B、5C、5D 和共用设备的验证串行。复用 `client/tests/unit/exit/`、`race/`、`training/`、`settings/` 及 Android 单测。旧态无法读取或设备未恢复时停止，按[验收指南](../testing/v2-acceptance-guide.md)处理。

## 8. 验收工具单独核验

[任务表](../TASKS.csv) 记载历史 Gate 通过。[主控台现场](../MASTER_CONSOLE_STATE.md) 在首版方案基准记录前置工具已随 `ed6707d` 合入、正式分项验收未启动。两者对应不同证据。实施前重新核对现场，以及 `codex/v2-acceptance-incremental`、`codex/v2-acceptance-reconstruction`、`codex/v2-device-diagnostics`、`codex/v2-release-acceptance` 的提交、等价改动、路径和归属。分支尚未合并不能据此推断内容缺失。

**固定来源。** 每次取证记录实际工具仓库提交、执行入口和汇总器路径、清单摘要、候选提交及测试和正式 APK 身份。`Status`、`Finalize` 及续跑前核对实际调用来源。先使用运行记录，不改判定器。R2 记录 `15aeaa9`、`ad01a50` 存在等价补丁，诊断覆盖文件已移植，`64715cb` 尚有旧工具差异。按路径复核，禁止整枝覆盖。

**独立范围。** 分别评估 `scripts/run_v2_acceptance.ps1` 入口、`scripts/sim-gate/staged.py` 批次、`report.py` 汇总、`release_audit.py` 审计、`scripts/sim-device/` 下设备锁与恢复。每次只选一项并列明文件及对应测试。冻结 `manifest.json`、判据和样本。工具候选不修改产品，产品候选不修改判定器。验收工具通过独立检验前不得用于正式签收。

1. 先封存同一组输入、命令参数、退出码、预期报告和只读历史样本。新旧工具在独立副本上比较，检查 `Status` 零写入、阶段不可覆盖、暂停续跑连续性、重复采纳、缺项、混提交及 APK 不匹配。无效样本只用于工具测试，不得进入正式证据。
2. 逐项核对判定优先级 `RESTORE_FAILED > INVALID_EVIDENCE > BLOCKED_ENV > IN_PROGRESS > NEEDS_FIX > PASS`，对应退出码 `4 / 3 / 2 / 2 / 1 / 0`。未完成批次不可发布。保留历史失败记录。恢复失败优先阻断。
3. D02 按 A1 → B → A2 连续交接，核对每机锁、待恢复日志与共享状态。A2 只恢复 A，B 独立持锁恢复并核验，两端完成才可封存。D04 为两台不同真机分别锁屏 300 秒，每机采样至少 285/300、窗口至少 57/60、注入至少 99%、最长缺失不超过 30 秒，不跨机平均。
4. R01 核对正式包物理隔离，R02 对照批准基线，R03 核对提交、版本、工具链、APK 摘要及签名证书。`test_staged_acceptance.py`、`test_report.py`、`test_release_audit.py`、`test_track_coverage.py` 和脚本解析只证明工具自身行为。
5. 正式签收限同候选、同 Release 批次、固定构建，G01–G31、S01–S06、D01–D06、R01–R03 共 46 项全部采纳通过，全部 W/M/F 断言和恢复证据有效且 `release_eligible=true`。历史、Quick、Diagnostic 和跨提交结果不能补项。工具变更后不得改判正在取证的批次。

## 9. 性能采样与复审交付

以下为建议测量方法。实际基准和候选在同机、同依赖和同数据下交替运行，记录运行顺序、CPU、内存、系统、数据库、浏览器及工具版本，保留原始样本和异常原因。

| 对象 | 测量口径 | 判断 |
| --- | --- | --- |
| 历史详情 HTTP | 双人样本只验证次数。另选典型已结束赛事，冻结人数、点数、照片尝试、残缺分段比例和数据库摘要。冷请求用进程重启后首次请求，热请求固定预热后重复。分组记样本数、中位数、p95、SQL 及排名与分段调用次数、响应字节 | 预先指定比较冷或热、具体分位和采样轮数。行为不等价先停止。波动未明确前不承诺 20% |
| 教练分析 G28 | 复用 [90,000 点测试](../../server/tests/heavy/test_g28_analysis_perf.py)，按 [G28 对照](../testing/v2-gates-reference.md) 连续 3 次采样 | 沿用 p95 < 1.5 秒、SQLite 原生内存峰值 < 64 MB。该阈值不移用于历史详情 |
| Web 首屏 | 建议以登录后的赛事列表为主入口，登录页另记。固定生产构建、浏览器、压缩算法、网络和缓存条件。冷启动记录首屏实际请求的 JS/CSS 压缩字节、请求清单和可交互时间。制图台与教练分析按懒加载入口分开测 | 首屏以实际请求为准，避免把构建总量或未加载资源算入。20% 仅针对待确认入口的压缩字节假设 |

**测量与停损。** 历史使用典型样本及接近 50 人的样本，首屏按上表入口，建议每组先做两轮同版本重复测量估计波动，再交替测试基准与候选，每轮各 10 次冷启动、30 次热请求。保存每组原始值、测量顺序与波动范围，小样本尾部分位只作观察。两轮收益方向不一致或差值未超出同版本波动时，不宣称提速，也不追加拆分。SQL、内存、字节或交互时间出现可复现退化时暂停，定位并撤回引入退化的改动。G28 原有三次采样单列，不改变冻结判据。无性能改善不否定已经证明的依赖或重复计算消除。

交付时逐项提交基准与候选哈希、写入清单、依赖顺序、对照输入与原始输出、差异解释、回退演练及未跑项目。先判断业务等价、权限与恢复，再比较收益。缺少必要证据的候选保留待核实状态。阶段 6 负责综合回归和文档收口，各项契约检查在对应候选完成。

## 10. 本批任务与依赖

下表定义任务规格，分支名为预留名称。[任务表](../TASKS.csv) 统一维护审批、状态、提交与检验结论。每项开发前执行 1A，核对实际主干、既有文件和并行写集，按 [PLAYBOOK](../PLAYBOOK.md) 正式派发后才能动工。无公开契约、业务行为、数据库或持久化格式变更授权。

| 任务 ID | 交付与写入上限 | 前置、验收与停止点 |
| --- | --- | --- |
| `ARCH-SERVICE-IMPORT` | **1B 解除后端服务对 API 路由装配的反向依赖**。`server/app/errors.py`（新增）、`server/app/api/errors.py`、`server/app/services/athlete_auth.py`、`server/app/services/event_helpers.py`、`server/app/services/run_helpers.py`、`server/app/services/training.py`、`server/tests/unit/test_service_imports.py`（新增） | 首批第一项，完成 1A 导入及契约基线后执行。仅迁移同一 ApiError 与引用，保留 API 兼容导出和响应定义。24 个原服务及新增服务、两个入口逐进程导入，异常身份、HTTP 与原序类型生成零漂移。 |
| `ARCH-HISTORY-REUSE` | **2A 赛事历史详情复用同一读快照内的排名与分段**。`server/app/api/event_admin.py`（仅历史只读组装及私有计算）、`server/tests/unit/test_web_upgrade_w3_backend.py`（仅历史详情） | 首批第二项，依赖 ARCH-SERVICE-IMPORT 合入后重建 1A。双人样本每请求排名 3→1、分段 4→2，零控制点短路，SQL 无新增按人查询，完整 JSON、CSV、PNG 与并发快照等价。与其他 event_admin.py 写入串行。 |
| `ARCH-TRACK-DELETE-TEST` | **个人轨迹删除二次校验回归用例同步**。`server/tests/unit/test_v2_athlete_backend.py`（仅 test_delete_athlete_tracks_scoped_and_idempotent 及同端点负例） | 独立测试补正，先复现 05be42f 后旧用例偏差。未认证 401，缺失或错误二次校验 403 且数据不变，正确校验仅删目标两类轨迹，重试幂等，不存在目标 404。禁改生产鉴权。可与 1B 并行，2A 读此文件按各自基准复核。 |
| `ARCH-WEB-HISTORY-CALC` | **4A 提取历史分段矩阵及失误雷达纯计算**。`client/src/web/pages/HistoryPage.tsx`（仅计算提取、引用和兼容导出）、`client/src/web/pages/historySplits.ts`（新增）、`client/tests/unit/web-history/historySplits.test.ts`（新增） | 完成 1A Web 历史对照，冻结接口后可与 2A 并行。保留原导出，覆盖样本阈值、缺段、并列与选手选择。核对同场读写交错、跨场迟到请求及两类 CSV，禁止修改请求控制与视觉。 |
| `ARCH-WEB-GPX-PARSE` | **4B 提取制图台 GPX 文本解析及坐标换算**。`client/src/web/map-studio/paperEngine.ts`（仅 parseGpxText、GpxData 及其接线）、`client/src/web/map-studio/parseGpx.ts`（新增）、`client/tests/unit/map-studio/parseGpx.test.ts`（新增） | 完成 1A 解析样本与浏览器对照后可同 4A 并行。显式传入比例尺及必要 Paper.js 能力。保留点序、分段、航点、包围盒、无效输入及错误语义。禁止改场景、撤销与导出。 |
| `ARCH-REGRESSION` | **6 本批架构优化集成回归与差异记录**。`docs/testing/architecture-optimization-regression.md`（新增，仅本批脱敏验证记录） | 依赖其余五项合入，固定同一产品提交，按方案 §10 核对实际差异、功能回归、性能样本及回退证据。未通过项如实阻断，禁止调整判据、修改实现或替代正式 Gate。 |

**执行顺序。** 首先对照 §7 完成 R2 问题的独立复核，保留原结论和复核证据。登记不代表复核通过。优先推进 1B，随后 2A。测试补正独立于后端实现，4A、4B 各自完成样本准备后可并行。每个任务都能在自身合入后停止。§6 的展示拆分、制图交互、服务端发布和 §3 的 2B、3A、3B、移动及独立工具线只列后续条件，不纳入本批开发任务。3A 若再次评估，先核对 `run_splits` 的两个路由调用方及 `run_views` 依赖，禁止服务反向依赖路由。

**综合回归交付。** 选定前五项均已合入的干净提交，记录五项实际合入提交、对照版本、运行环境、命令、原始证据位置和每项结果。按 §4–6 汇总对应测试、隔离浏览器验证、两类导出和无权限变化的证据。按 §9 区分实际测量与未测项目。以隔离副本核查各任务可独立回退，记录首个偏差及依赖项。缺必需证据时列出未完成项并阻断收口。原始数据与凭据不得入库，文档中只保留脱敏摘要。
