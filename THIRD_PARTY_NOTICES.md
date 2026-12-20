# 第三方资源

项目自有源码和文档采用 [MIT 许可证](LICENSE)。随附第三方资源适用各自的许可。

- **Noto Sans SC Bold** 采用 SIL OFL 1.1。[字体许可](server/app/assets/fonts/LICENSE_NOTO.txt)
- **DejaVu Sans Bold** 随附 DejaVu、Bitstream Vera 和 Arev 授权声明。[字体许可](server/app/assets/fonts/LICENSE_DEJAVU.txt)
- **Gradle Wrapper** 采用 Apache 2.0。仓库内 Wrapper JAR 的 SHA-256 与官方 Gradle 8.2 和 8.2.1 Wrapper 一致，配置下载的 Gradle 发行版为 8.7。[许可全文](client/android/gradle/wrapper/LICENSE-APACHE-2.0.txt) · [上游源码](https://github.com/gradle/gradle/tree/v8.2.1) · [官方校验值](https://gradle.org/release-checksums/)
- 前后端依赖由安装工具按 [前端锁文件](client/pnpm-lock.yaml) 和 [后端锁文件](server/uv.lock) 获取。分发构建产物时，按实际打包的依赖及模型核对随附许可和版权声明。
- 高德地图服务及其地图数据适用高德条款。使用者配置自己申请的 Key。地图截图与导出成果的公开分发须核对适用的服务授权。[高德开放平台服务协议](https://lbs.amap.com/pages/terms/) · [静态地图文档](https://lbs.amap.com/api/webservice/guide/api/staticmaps/)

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
