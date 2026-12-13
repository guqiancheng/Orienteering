# M5-WINDOWS-DEPLOY / R1 独立检验报告

结论：PASS（0 严重 / 0 一般 / 3 建议）。一键脚本在 `-StrictClean` 干净环境下完整跑完「运行时自动安装 → 依赖 → 建库 → 网页构建 → 启动服务 → 健康检查」闭环；默认不覆盖既有 `.env`、`client/.env.local` 与数据目录；脚本无硬编码密钥，真实密钥仅进本机 `%LOCALAPPDATA%` 下的私人包；全部改动落在授权路径内，无共享契约与任务表改动。

## 固定输入与范围

- 基准 `9b5046e`；开发 `cb59c1c`（`cb59c1c8d7cda147cf0aac964b1b8ce519e80f94`）；前轮报告 无。
- 核验开始时 `codex/m5-windows-deploy` HEAD 等于固定开发提交 `cb59c1c`，`git status --porcelain` 为空（工作区 clean）。`9b5046e..cb59c1c` 仅 1 个提交，已逐提交 `git show` 核对。
- 差异路径与任务表授权完全一致（518 行新增，0 删除）：`.gitignore`（+4）、`README.md`（+14）、新增 `scripts/windows-deploy/build-private-package.ps1`（+164）、`scripts/windows-deploy/deploy.ps1`（+326）、`scripts/windows-deploy/launcher.cmd`（+10）。未改共享契约（`models.py`/`schemas.py`/`schema.d.ts`/`domain/`）、未改 `docs/TASKS.csv`/`TASKS.xlsx`、未动依赖锁文件。`git diff --check 9b5046e..cb59c1c` 通过（exit 0）。
- 独立性：开发提交 Trailer 自记 `Agent: Codex(Sol)`；本轮核验由本会话独立执行，未参与该提交的开发。

## 逐项核查

1. **路径授权合规**：5 个文件全部落在 `scripts/windows-deploy/`、`README.md`、`.gitignore`。`git ls-files` 确认仅 `.env.example` 被跟踪，`.env` 与 `client/.env.local` 未入库；无任务表与共享契约改动。
2. **无硬编码密钥**：在 `scripts/windows-deploy/` 下扫描 `key/secret/password/token/amap` 赋值（值 ≥12 字符）零匹配。脚本仅以变量名引用 `AMAP_WEB_SERVICE_KEY`/`VITE_AMAP_JS_KEY`/`VITE_AMAP_SECURITY_CODE`/`ADMIN_PASSWORD`；真实值由 `build-private-package.ps1:59-67` 从本机 `.env` 读取，且只校验存在性、绝不打印密钥值（`build-private-package.ps1:68`）。
3. **真实密钥仅进本机私人包**：`build-private-package.ps1` 输出默认 `%LOCALAPPDATA%\Orienteering\private-package`（仓库外）；robocopy 排除 `.env`/`.env.local`/`.env.*.local`/`.git`/构建产物/`docs/handoffs` 后，才写入含真实配置的 `.env` 与 `client/.env.local`，并在输出包 `.gitignore` 追加 `.env` 与 `client/.env.local`（`build-private-package.ps1:75-142`）。脚本本身与仓库不含任何密钥。
4. **运行时检测/安装**：`deploy.ps1` 检测 `uv`（缺失则官方脚本装到 `~/.local/bin`，`deploy.ps1:126-140`）、`Node>=20`（缺失则下载便携 zip 到 `ToolsDir`，`142-175`）、`pnpm>=11`（缺失则经 `npm` 装到隔离 `npm-global` 并设 `NPM_CONFIG_PREFIX` 避免污染主机，`177-195`）；Python 由 `uv sync` 自动托管（`197-206`）。`-StrictClean` 重置 PATH 强制走自动安装分支（`101-112`）。
5. **依赖 → 建库 → 构建 → 启动 → 开浏览器**：`uv sync --frozen`（`198-206`）→ `pnpm install --frozen-lockfile`（`215-223`）→ `.env` 缺失才从 `.env.example` 生成、已存在则保留（`227-239`）→ `client/.env.local` 缺失才从根 `.env` 提取 `VITE_` 行、已存在则保留（`241-256`）→ `dist-web` 缺失或 `-ForceRebuild` 才构建，否则复用（`258-279`）→ `alembic upgrade head` 不删既有数据（`281-293`）→ `uvicorn` 启动后后台轮询 `/health` 达 200 则 `Start-Process` 打开浏览器（`295-326`）。
6. **版本与锁文件兼容**：脚本硬编码 `pnpm@12.28.0`（`deploy.ps1:190`）与 `client/package.json` 的 `packageManager` 完全一致；`engines` 要求 `node>=20`/`pnpm>=11` 与脚本检测阈值一致，`--frozen-lockfile` 不会因版本不符失败。
7. **并发与契约**：纯新增部署脚本与文档，无共享契约变更、无请求状态写入、无并发面；单次部署会话内无竞态。
8. **提交信息合规**：`cb59c1c` 采用中文结构化三段式 + Trailer（`Task: M5-WINDOWS-DEPLOY` / `Round: R1` / `Agent: Codex(Sol)` / `Role: Dev`）；`git diff --check` 无空白错误；两个 `.ps1` 经 PowerShell Parser 解析均无语法错误。

## 独立验证（隔离轻量，一次执行）

- **语法**：对 `deploy.ps1` 与 `build-private-package.ps1` 用 `[System.Management.Automation.Language.Parser]::ParseFile` 解析，均 `PARSE_OK`。
- **密钥与跟踪**：Grep 零硬编码密钥；`git ls-files` 仅 `.env.example` 被跟踪。
- **完整 clean 运行**：在任务 worktree 内以 `-StrictClean -NoBrowser -Port 18479 -DataDir C:/Users/Administrator/.codex/tmp/m5-windows-deploy-review/data` 后台启动 `deploy.ps1`，轮询 `http://127.0.0.1:18479/health`。结果：`/health` 200、`/` 200（SPA index，len=486）、`/api/v1/admin/events` 401（鉴权中间件生效）。日志证实完整链路：StrictClean 重置 PATH → `uv 0.13.7`（已在 `~/.local/bin`）→ 便携 **Node v20.20.2** 下载解压到 `%LOCALAPPDATA%\Orienteering\tools` → **pnpm 12.28.0** 装入隔离 `npm-global`（均非主机 nvm/全局 pnpm）→ `uv sync` 自动托管 **CPython 3.12.16** 装 48 包 → `pnpm install --frozen` 装 339 包（supply-chain 校验通过）→ `vite build:web` 转换 1713 模块 → `alembic` 升级 `0001→0002` → `uvicorn` 监听 `127.0.0.1:18479`。验证后 `taskkill /T /F` 停止进程树，端口 18479 已释放。
- **不覆盖既有数据**：运行前预埋 `.env`（含 `REVIEW_SENTINEL_ENV_PRESERVE`）、`client/.env.local`（含 `REVIEW_SENTINEL_CLIENT_ENV_LOCAL_PRESERVE`）、隔离数据目录 marker。运行后三项哨兵全部保留（`ENV_PRESERVED=True` / `CLIENT_ENV_LOCAL_PRESERVED=True` / `DATA_MARKER_PRESERVED=True`）；日志显式打印 `[OK] 已存在 .env（保留不覆盖）` 与 `[OK] 已存在 client/.env.local（保留不覆盖）`；`alembic` 迁移未删除既有 marker 与数据。
- **工作树未污染**：运行生成的 `.env`/`client/.env.local`/`node_modules`/`.venv`/`dist-web`/`__pycache__` 均被根 `.gitignore` 覆盖，`git status --porcelain` 始终为空（exit 0），HEAD 保持 `cb59c1c` 不变。验证后已清理本次生成的产物与隔离运行根，恢复工作树 pristine。
- **未覆盖项说明**：`-NoBrowser` 下未实际触发浏览器弹窗（无头环境不便验证），但 `/health` 达 200 的前置条件已满足，`Start-Job` 内 `Start-Process` 打开浏览器的代码路径（`deploy.ps1:302-317`）经静态核对正确；开发提交信息记录其二次正常运行已自动打开浏览器，与此一致。本核验未运行 `build-private-package.ps1`（避免读取并落盘真实密钥），其密钥隔离逻辑经静态逐行核对。

## 建议（T 级，不阻断）

- **T1**：`deploy.ps1` 未把 `ToolsDir` 写入用户永久 PATH，故无主机 Node 的机器每次重运行都会重新解压便携 Node（zip 已缓存、不重复下载）。可考虑将 `ToolsDir` 持久加入用户 PATH 以实现真正跳过；当前重运行仍较快且保持主机干净，属设计取舍。
- **T2**：`build-private-package.ps1` 的 robocopy 以路径式 `/XF 'docs/TASKS.xlsx'` 排除（行 81），部分 robocopy 版本对带分隔符的 `/XF` 匹配行为不一，且未排除 `docs/TASKS.csv`；私密包不含密钥但会附带内部任务跟踪信息。建议改为按文件名排除（如 `/XF TASKS.xlsx TASKS.csv`）或排除整个任务表目录，更稳。
- **T3**：`deploy.ps1` 直接被 `powershell -File` 调用（不经 `launcher.cmd`）时控制台中文可能因未 `chcp 65001` 显示乱码；经 `启动.cmd` 双击会先 `chcp 65001` 故正常。可在 `deploy.ps1` 顶部设置 `[Console]::OutputEncoding = [Text.Encoding]::UTF8` 增强健壮性。
