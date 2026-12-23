# 第三方资源

项目自有源码和文档采用 [MIT 许可证](LICENSE)。随附第三方资源适用各自的许可。

- **Noto Sans SC Bold** 采用 SIL OFL 1.1。[字体许可](server/app/assets/fonts/LICENSE_NOTO.txt)
- **DejaVu Sans Bold** 随附 DejaVu、Bitstream Vera 和 Arev 授权声明。[字体许可](server/app/assets/fonts/LICENSE_DEJAVU.txt)
- **Gradle Wrapper** 采用 Apache 2.0。仓库内 Wrapper JAR 的 SHA-256 与官方 Gradle 8.2 和 8.2.1 Wrapper 一致，配置下载的 Gradle 发行版为 8.7。[许可全文](client/android/gradle/wrapper/LICENSE-APACHE-2.0.txt) · [上游源码](https://github.com/gradle/gradle/tree/v8.2.1) · [官方校验值](https://gradle.org/release-checksums/)
- 前后端依赖由安装工具按 [前端锁文件](client/pnpm-lock.yaml) 和 [后端锁文件](server/uv.lock) 获取。分发构建产物时，按实际打包的依赖及模型核对随附许可和版权声明。
- 高德地图服务及其地图数据适用高德条款。使用者配置自己申请的 Key。地图截图与导出成果的公开分发须核对适用的服务授权。[高德开放平台服务协议](https://lbs.amap.com/pages/terms/) · [静态地图文档](https://lbs.amap.com/api/webservice/guide/api/staticmaps/)

## 演示地形底图（Mapzen Terrain Tiles / Tilezen）

仓库 [scripts/assets/demo_maps/](scripts/assets/demo_maps/) 随附 10 份 IOF 风格演示地形底图 PNG（6 份纯净底图 `demo_*_base.png` 与 4 份含示范路线的成品图 `demo_*_finished.png`），由 [scripts/generate_demo_maps.py](scripts/generate_demo_maps.py) 生成，取得日期 **2026-12-22**。底层高程来自公开的 **Mapzen Terrain Tiles（Tilezen Joerd 数据集，AWS Open Data `elevation-tiles-prod` Terrarium 编码）**：

- 瓦片源：`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`（[AWS Registry of Open Data · Terrain Tiles](https://registry.opendata.aws/terrain-tiles/)、[Tilezen Joerd 源码与文档](https://github.com/tilezen/joerd)）。
- 上游署名要求：[Tilezen Joerd Attribution](https://github.com/tilezen/joerd/blob/master/docs/attribution.md) 与 [Data Sources](https://github.com/tilezen/joerd/blob/master/docs/data-sources.md)；Mapzen 权利说明见 [Mapzen rights](https://mapzen.com/rights)。使用 Mapzen 托管瓦片服务时要求署名包含 **Mapzen** 及下列数据源声明。
- 本项目使用的 10 个区域均为中国大陆陆地区域（zoom 13–14）：北京西山、香山、百望山、八大处、鹫峰、凤凰岭（6 份纯净底图）、北京蟒山、妙峰山、杭州西湖宝石山、南京紫金山（4 份成品图）。按 Tilezen 数据源覆盖说明，中国大陆陆地未列入更高分辨率区域数据集，zoom 13–14 陆地由 **SRTM** 提供（30 m 标称，全球中高纬度/中高缩放陆地；低缩放 4–6 级使用 **GMTED2010**，高纬 >60° 的 GMTED2010 兜底不适用于本批区域）；海洋/水域由 ETOPO1 提供水深，10 个区域均为陆地内部，未使用海洋水深数据。项目未逐瓦片读取 `X-Imagery-Sources` 响应头，上述归属依据 Tilezen 公开的按缩放级别数据源表核查。
- 必须保留的署名声明（[Attribution 文档](https://github.com/tilezen/joerd/blob/master/docs/attribution.md) 原文）：`Mapzen`；`United States 3DEP (formerly NED) and global GMTED2010 and SRTM terrain data courtesy of the U.S. Geological Survey.`；SRTM 单独声明为 `SRTM data courtesy of the U.S. Geological Survey`，GMTED2010 为 `GMTED2010 data courtesy of the U.S. Geological Survey`（USGS 公共领域数据，无使用限制，须遵循 USGS 标准免责声明）。
- 本仓库的等高线、阴影、配色、道路/植被装饰与合成示范路线均由 `generate_demo_maps.py` 算法渲染或合成，**仅作演示用途**，不代表实地测绘图或真实定向地图，不得用于正式比赛、导航或户外安全决策。

## 核心运行时直接依赖摘要

以下仅列出 Web / Android WebView 前端与后端服务直接使用的核心运行时依赖；确切版本以 [client/package.json](client/package.json)、[server/pyproject.toml](server/pyproject.toml) 与 [client/android/app/build.gradle](client/android/app/build.gradle) 为准。各依赖的许可证与版权声明随安装包分发，具体条款以锁文件解析出的依赖包随附文件为准。

### 前端（Web 与 Android WebView）

| 依赖 | 用途 |
| --- | --- |
| React / React DOM | 界面组件渲染 |
| React Router | 页面路由 |
| Zustand | 前端状态管理 |
| Radix UI Dialog | 无障碍对话框原语 |
| Framer Motion | 界面动效 |
| Lucide React | 界面图标 |
| Paper.js | 制图台矢量画布 |
| AMap JSAPI Loader | 在线高德模式地图脚本加载（图片制图不加载） |
| ZXing（`@zxing/browser`、`@zxing/library`） | 二维码扫描、生成与解码 |
| Capacitor（core、app、camera、filesystem、preferences） | Android 容器与原生能力桥接 |
| clsx、tailwind-merge | 类名组合与冲突合并 |

### 后端（Python 服务）

| 依赖 | 用途 |
| --- | --- |
| FastAPI | HTTP API 与请求校验框架 |
| Uvicorn（standard） | ASGI 服务器 |
| SQLAlchemy | ORM 与数据库访问 |
| Alembic | 数据库迁移 |
| Pydantic | 数据模型与校验 |
| httpx | HTTP 客户端（高德接口调用） |
| Pillow | 地图、点标卡与图片合成 |
| rapidocr-onnxruntime | 打卡照片文字识别（OCR） |
| qrcode[pil] | 报名与接管二维码生成 |
| python-multipart | 表单与文件上传解析 |
| itsdangerous | 会话与令牌签名 |
| python-dotenv | 读取 `.env` 配置 |

### Android 原生与传递依赖

- `client/android/app/build.gradle` 直接声明 AndroidX AppCompat、CoordinatorLayout、Core SplashScreen，以及 Capacitor 的 `capacitor-android`、`capacitor-cordova-android-plugins` 与 `capacitor.build.gradle` 中出现的插件模块；SDK 与 AndroidX 版本变量见 [client/android/variables.gradle](client/android/variables.gradle)，平台工程见 `@capacitor/android`。
- `androidx.profileinstaller` 等未直接声明的 AndroidX 库，由 `androidx.core`、`androidx.activity` 等上游库作为传递依赖引入（随对应 AndroidX 工件按 Apache 2.0 分发）；具体版本与许可声明以 Gradle 依赖解析及打包产物中的 `META-INF` 文件为准。
- 开发与测试工具（Vite、TypeScript、Vitest、Playwright、oxlint、pytest、ruff 等）不随运行时分发；若构建产物中实际包含，按各自许可执行。高德地图脚本仅在在线高德模式由浏览器运行时加载，不随仓库源码打包。
