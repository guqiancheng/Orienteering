# Orienteering Android 壳工程说明

本目录是面向 Capacitor Android 6 的原生壳工程，零 Google Play Services（GMS）依赖，定位、前台轨迹记录、离线指南针、单调时钟与相机权限桥接全部直接调用 Android 原生 API。

## 1. 构建与测试命令

在 `client/` 目录执行：

```powershell
# 同步移动端 Web 产物与 Capacitor 配置，并构建默认 debug APK
pnpm android:build

# 仅同步移动端 Web 产物与 Android 工程（不触发 Gradle 构建）
pnpm android:sync
```

在 `client/android/` 目录执行 Gradle 任务：

```powershell
# 构建隔离测试包 simDebug（含 .sim 测试桥）
.\gradlew.bat assembleSimDebug

# 运行 simDebug JVM 单元测试（不依赖真机）
.\gradlew.bat testSimDebugUnitTest

# 构建正式发布包 release（需外部注入签名材料）
.\gradlew.bat assembleRelease
```

> **重要**：`client/android/capacitor.settings.gradle` 中的插件路径由 `cap sync android` 根据本机 `node_modules/.pnpm` 自动生成。换机或更新依赖后，**必须先执行 `pnpm android:sync`（或 `cap sync android`）再运行 `gradlew`**，不要手工编辑 `capacitor.settings.gradle`。

## 2. 版本与构建配置

对照 `client/android/app/build.gradle`、`client/android/variables.gradle`、`client/android/build.gradle` 与 `client/android/gradle/wrapper/gradle-wrapper.properties`：

| 配置项 | 当前值 |
| --- | --- |
| `applicationId` / `namespace` | `com.orienteering.app` |
| `versionCode` / `versionName` | `3` / `2.0.1` |
| `minSdkVersion` / `compileSdkVersion` / `targetSdkVersion` | `22` / `34` / `34` |
| Java 编译级别 | Java `17`（`sourceCompatibility` / `targetCompatibility`） |
| Gradle / Android Gradle Plugin | Gradle `8.7` / AGP `8.5.2` |
| 仪器化测试构建类型 | `testBuildType "simDebug"` |

## 3. 双构建隔离（`simDebug` vs `release`）

| 维度 | `simDebug`（隔离测试构建） | `release`（正式发布构建） |
| --- | --- | --- |
| 包名（`applicationId`） | `com.orienteering.app.sim`（`applicationIdSuffix ".sim"`） | `com.orienteering.app` |
| 测试桥代码 | 仅在 `src/simDebug/` 下包含 `SimInputBridge.java` 与 `SimInputInstaller.java` | 不包含任何测试桥、调试入口或仿真素材 |
| 网络安全配置 | 继承 `debug`，允许局域网明文 HTTP 调试 | `src/release/AndroidManifest.xml` 与 `network_security_config.xml` 强制 `usesCleartextTraffic="false"`，禁用明文 HTTP 与混合内容，仅信任系统 CA |
| 模拟 GPS | 调试与测试阶段可显式开启 | 正式构建默认关闭并禁用模拟定位 |
| 签名方式 | 使用默认调试签名 | 从仓库外注入：`KEYSTORE_PROPERTIES` 文件路径，或环境变量 `KEYSTORE_FILE`、`KEYSTORE_PASSWORD`、`KEY_ALIAS`、`KEY_PASSWORD`；未提供时保持未签名，禁止作为正式包分发 |

## 4. 核心原生模块

全部正式原生模块位于 `client/android/app/src/main/java/com/orienteering/app/`：

| 模块 | 职责与关键机制 |
| --- | --- |
| `TrackRecorderService` | Android 14（`targetSdk 34`）`location` 类型前台定位服务；启动前复核权限与前置条件，记录定位到 NDJSON 分段，支持 `6 小时` 自动停表闹钟（`SCHEDULE_EXACT_ALARM`）。 |
| `TrackRecorderController` | 纯 Java 状态机与安全停表协调器；负责 `5 分钟` / `500 点` 分段轮转、`6 小时` 超时保护、停表原因落盘与有序资源释放，便于 JVM 单元测试覆盖。 |
| `TrackSegmentWriter` | 纯 Java NDJSON 分段写入器；将轨迹写入 `<Directory.Data>/tracks/` 下的新文件（`.ndjson.active` → 发布为 `.ndjson`），防止重启覆盖历史分段，并维护 `last-stop.json`。 |
| `NativeCompassPlugin` | 完全离线定向指南针；优先 `TYPE_ROTATION_VECTOR`，回退 `TYPE_ACCELEROMETER + TYPE_MAGNETIC_FIELD`，取得有效 WGS-84 定位后用 `GeomagneticField` 做真北修正，含单位圆平滑与 `1,500 ms` 过期保护。 |
| `NativeClockPlugin` | 在单次桥接调用内原子返回 `SystemClock.elapsedRealtime()` 单调时钟与 `BootIdentity.getBootId()` 开机标识，避免跨次读取漂移。 |
| `NativeQrScannerPlugin` | 声明并桥接相机权限别名，配合纯 JS `@zxing/browser` 完成二维码扫描。 |
| `NativeGpsPlugin` / `GpsFixSelector` | 直接封装原生 `LocationManager`（`GPS_PROVIDER` 优先，`NETWORK_PROVIDER` 兜底），提供最近定位缓冲与精度优选。 |

## 5. 权限与可选硬件声明

对照 `client/android/app/src/main/AndroidManifest.xml`：

- **网络**：`INTERNET`、`ACCESS_NETWORK_STATE`。
- **定位与前台服务**：`ACCESS_COARSE_LOCATION`、`ACCESS_FINE_LOCATION`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_LOCATION`、`POST_NOTIFICATIONS`、`SCHEDULE_EXACT_ALARM`。
- **相机**：`CAMERA`（点标拍照与 JS 扫码）。
- **可选硬件**（均声明 `android:required="false"`，确保平板或无磁力计设备仍可安装）：
  - `android.hardware.location.gps`
  - `android.hardware.camera`
  - `android.hardware.sensor.compass`
