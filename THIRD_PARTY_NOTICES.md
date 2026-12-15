# 第三方资源

项目自有源码和文档采用 [MIT 许可证](LICENSE)。随附第三方资源适用各自的许可。

- **Noto Sans SC Bold** 采用 SIL OFL 1.1。[字体许可](server/app/assets/fonts/LICENSE_NOTO.txt)
- **DejaVu Sans Bold** 随附 DejaVu、Bitstream Vera 和 Arev 授权声明。[字体许可](server/app/assets/fonts/LICENSE_DEJAVU.txt)
- **Gradle Wrapper** 采用 Apache 2.0。仓库内 Wrapper JAR 的 SHA-256 与官方 Gradle 8.2 和 8.2.1 Wrapper 一致，配置下载的 Gradle 发行版为 8.7。[许可全文](client/android/gradle/wrapper/LICENSE-APACHE-2.0.txt) · [上游源码](https://github.com/gradle/gradle/tree/v8.2.1) · [官方校验值](https://gradle.org/release-checksums/)
- 前后端依赖由安装工具按 [前端锁文件](client/pnpm-lock.yaml) 和 [后端锁文件](server/uv.lock) 获取。分发构建产物时，按实际打包的依赖及模型核对随附许可和版权声明。
- 高德地图服务及其地图数据适用高德条款。使用者配置自己申请的 Key。地图截图与导出成果的公开分发须核对适用的服务授权。[高德开放平台服务协议](https://lbs.amap.com/pages/terms/) · [静态地图文档](https://lbs.amap.com/api/webservice/guide/api/staticmaps/)
