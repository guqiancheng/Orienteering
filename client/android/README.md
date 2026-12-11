# Orienteering Android 壳工程说明

## 1. M0 阶段空壳 APK 构建（M1-1 合入前）

`client/index.html` 与 `client/vite.config.ts` 属于 M1-1 任务，因此在 M1-1 合入前 `pnpm build:mobile` / `pnpm android:build` 尚不可用。  
M0 阶段请使用一键脚本从仓库内跟踪的验证页 `spike-web/index.html` 重建可安装调试 APK：

```powershell
# 完整同步 + JUnit 单元测试 + 构建 app-debug.apk
powershell -ExecutionPolicy Bypass -File .\client\android\spike-web\build-spike-apk.ps1

# 无 JDK/Android SDK 环境下仅验证 webDir 同步与 Capacitor 配置生成
powershell -ExecutionPolicy Bypass -File .\client\android\spike-web\build-spike-apk.ps1 -SyncOnly
```

产出路径：`client/android/app/build/outputs/apk/debug/app-debug.apk`（已加入 `.gitignore`）。

## 2. M1-1 合入后的正式构建

M1-1 建立 `vite.config.ts` 与移动端入口后，恢复标准构建命令：

```powershell
cd client
pnpm android:build
```

> **重要**：`client/android/capacitor.settings.gradle` 中的插件路径由 `cap sync android` 根据本机 `node_modules/.pnpm` 自动生成。换机或更新依赖后，**必须先执行 `cap sync android`（或上述构建脚本）再运行 `gradlew`**，不要手工编辑 `capacitor.settings.gradle`。

## 3. 原生能力与架构约定

- **零 GMS 依赖**：已移除 Google Play Services 与 `@capacitor/geolocation`；定位由 `NativeGpsPlugin.java` 直接封装 Android 原生 `LocationManager`（`GPS_PROVIDER` 优先，`NETWORK_PROVIDER` 室内兜底），扫码采用纯 JS `@zxing/browser`。
- **M3 直接复用**：`NativeGpsPlugin.java` 与 `GpsFixSelector.java` 已按 M3 实战需求包含最近定位缓冲（≤ 10s 精度最优）、单次定位回退宽限与生命周期回收，作为正式实现保留，而非临时抛弃代码。
- **模拟 GPS 开关**：`spike-web/index.html` 仅用于 M0 真机连通/权限验证（读写与正式封装一致的 Preferences 键 `orienteering.mock_gps`）；M3 设置页统一调用 `client/src/mobile/native/location.ts` 的 `setMockGpsConfig`（正式构建默认关闭）。
- **局域网明文 HTTP**：`capacitor.config.ts`（`androidScheme: 'http'`、`cleartext: true`）+ `AndroidManifest.xml`（`usesCleartextTraffic="true"`）+ `res/xml/network_security_config.xml` 协同放行局域网明文 HTTP 访问本地 PC 服务。

## 4. Gate 0 真机相机回收探针

1. 运行上方构建脚本，安装调试 APK，打开“拍照与回收恢复”。先拍一张确认普通返回显示 `source: getPhoto`、文件大小大于零且预览可见。
2. 再次点击拍照，等外置相机出现在前台，保持相机打开。用 ADB 记录宿主 PID，再回收后台宿主进程。

   ```powershell
   adb shell pidof com.orienteering.app
   adb shell am kill com.orienteering.app
   adb shell pidof com.orienteering.app
   ```

   第二次查询应无 PID。如果系统保留该进程，可在已知 PID 时用 `adb shell run-as com.orienteering.app kill -9 <PID>` 回收调试包进程，再确认 PID 消失。保留相机窗口及 Android 任务供系统派发结果，避免使用 `force-stop`。
3. 在相机里完成拍照并确认。应自动回到探针页并显示“恢复并落盘成功”，来源为 `appRestoredResult`，`photos/spike_*` 文件大小大于零且预览可见。记录手机型号、Android 版本、回收前后 PID 与此页证据。可用 `adb shell run-as com.orienteering.app ls -l files/photos` 复核应用私有目录。
4. 再回收一次并取消拍照，确认探针显示恢复失败且可重新拍照。
