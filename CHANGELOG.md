# Changelog

## [0.10.1](https://github.com/svchord/siyuan-devtools/compare/v0.10.0...v0.10.1) (2026-12-30)


### Bug Fixes

* **devtools:** retry local SiYuan previews after a certificate error ([ac77548](https://github.com/svchord/siyuan-devtools/commit/ac7754895589f7f7169395c9bb5fd85dbf09ace5))

## [0.10.0](https://github.com/svchord/siyuan-devtools/compare/v0.9.0...v0.10.0) (2026-12-28)


### ⚠ BREAKING CHANGES

* **node:** Node.js 22 is no longer supported. Upgrade to Node.js 24.0.0 or later before updating siyuan-devtools.

### Features

* **devtools:** add render timelines, animation controls and Chrome performance tracing ([1fb9332](https://github.com/svchord/siyuan-devtools/commit/1fb933250a643d50f5ae0278ef19c1a6bc023fe8))


### Bug Fixes

* **devtools:** harden page, browser and daemon lifecycles ([1140a9c](https://github.com/svchord/siyuan-devtools/commit/1140a9c5bfbbe372e52b5daa94247b1c0f635ba5))


### Build System

* **node:** require Node.js 24 and test on Node.js 24 and 26 ([6005ccd](https://github.com/svchord/siyuan-devtools/commit/6005ccd29a77274705c93ac6d371783c5eb2d5b9))

## [0.9.0](https://github.com/svchord/siyuan-devtools/compare/v0.8.0...v0.9.0) (2026-12-27)


### ⚠ BREAKING CHANGES

* **sandbox:** Replace sandbox_start.kernelPath with the server option --kernel-path or SIYUAN_DEVTOOLS_KERNEL_PATH. Assets now default to an empty private directory. Use linkAssets only for intentional shared writes.

### Bug Fixes

* **devtools:** verify desktop workspaces and keep page and snapshot targets consistent ([5103d6e](https://github.com/svchord/siyuan-devtools/commit/5103d6e31afb2ea3c63d5804edfbf9eeba3a902d))
* **sandbox:** isolate workspace writes and verify kernel ownership before shutdown ([cd7dc99](https://github.com/svchord/siyuan-devtools/commit/cd7dc990a0e1574de653378f824e2afbd1f74de1))


### Performance Improvements

* **devtools:** avoid duplicate navigation and appearance work and bound response caching ([9a1b04e](https://github.com/svchord/siyuan-devtools/commit/9a1b04ef1fd93e067a892757ce0d9c441eadab6c))

## [0.8.0](https://github.com/svchord/siyuan-devtools/compare/v0.7.1...v0.8.0) (2026-12-24)


### ⚠ BREAKING CHANGES

* add sandbox workspaces and explicit launch_client for multi-agent concurrency

### Features

* add sandbox workspaces and explicit launch_client for multi-agent concurrency ([14f25e0](https://github.com/svchord/siyuan-devtools/commit/14f25e0c060ddc29376db06d9709921efca8841f))

## [0.7.1](https://github.com/svchord/siyuan-devtools/compare/v0.7.0...v0.7.1) (2026-12-24)


### Bug Fixes

* resolve architecture audit issues and align tool contracts ([1768007](https://github.com/svchord/siyuan-devtools/commit/1768007d023582ce57b30e980b52d2f8e099ee94))

## [0.7.0](https://github.com/svchord/siyuan-devtools/compare/v0.6.0...v0.7.0) (2026-12-23)


### Features

* align Electron attach via DevToolsActivePort and test contracts ([2929bf7](https://github.com/svchord/siyuan-devtools/commit/2929bf7395df3f935f5507ab46dbe1f46f3f93b0))


### Bug Fixes

* activate Electron window on attach bringToFront ([17b4713](https://github.com/svchord/siyuan-devtools/commit/17b4713d36b3537b4ea8221c33ee861808f19cb8))
* resolve audit issues and Linux CI DevToolsActivePort failure ([1c252cd](https://github.com/svchord/siyuan-devtools/commit/1c252cd073f7e13164e0026085a3fca30529c4ed))

## [0.6.0](https://github.com/svchord/siyuan-devtools/compare/v0.5.3...v0.6.0) (2026-12-22)


### Features

* add CSS rule sources and console/network inspection tools ([a39d9f4](https://github.com/svchord/siyuan-devtools/commit/a39d9f4ae8942f7e711839f3a2ab039649755bd3))
* add dialog handling, semantic targeting, accessibility snapshot and performance metrics ([243b20d](https://github.com/svchord/siyuan-devtools/commit/243b20d6aa4e1476927be268fd9873583857959a))

## [0.5.3](https://github.com/svchord/siyuan-devtools/compare/v0.5.2...v0.5.3) (2026-12-18)


### Bug Fixes

* **test:** launch headless Chrome for fixture-only smoke ([05dcf91](https://github.com/svchord/siyuan-devtools/commit/05dcf9156564e2bda1cb7fa311e062ff3efa753e))

## [0.5.2](https://github.com/svchord/siyuan-devtools/compare/v0.5.1...v0.5.2) (2026-12-18)


### Bug Fixes

* correct wait_for and modal snapshots ([6ff645a](https://github.com/svchord/siyuan-devtools/commit/6ff645a22e1728b119f96eaaeb49b61ee372f1aa))

## [0.5.1](https://github.com/svchord/siyuan-devtools/compare/v0.5.0...v0.5.1) (2026-12-18)


### Bug Fixes

* read pseudo-element geometry through CDP ([c9b8ea6](https://github.com/svchord/siyuan-devtools/commit/c9b8ea63e6c4cc7d81cfb80f0217c757127560b4))

## [0.5.0](https://github.com/svchord/siyuan-devtools/compare/v0.4.1...v0.5.0) (2026-12-18)


### Features

* **cli:** add sdc alias for skill installer ([3da27d6](https://github.com/svchord/siyuan-devtools/commit/3da27d6d7096c85a8f5a36aafa3030d7ef6985ec))
* **cli:** align startup options and simplify npx entry ([d9d3fb6](https://github.com/svchord/siyuan-devtools/commit/d9d3fb6e89d1ae31af3be2a1a10ec668c077cffc))
* **daemon:** add background MCP daemon and CLI client ([990dde9](https://github.com/svchord/siyuan-devtools/commit/990dde9c49d89895b28fab1e34a71da2287dc34e))

## [0.4.1](https://github.com/svchord/siyuan-devtools/compare/v0.4.0...v0.4.1) (2026-12-17)


### Bug Fixes

* reuse existing SiYuan workspace on desktop launch ([dce9aaf](https://github.com/svchord/siyuan-devtools/commit/dce9aafd119028be662747e268c2ca5a2ee5bddf))

## [0.4.0](https://github.com/svchord/siyuan-devtools/compare/v0.3.0...v0.4.0) (2026-12-17)


### Features

* **do:** 补 setting / mousedown / mouseup，能改配置与读按压态 ([483d247](https://github.com/svchord/siyuan-devtools/commit/483d2474f03fbf56ecdb426fd11d4a723fb74068))
* **mcp:** 重构为 MCP server 并默认支持桌面客户端 ([da0abc0](https://github.com/svchord/siyuan-devtools/commit/da0abc0ef3d37109367125399931516434e09f41))
* 补 --pseudo 与 do class，覆盖伪元素和 Electron 环境测量 ([8d88f5d](https://github.com/svchord/siyuan-devtools/commit/8d88f5dd6a9db00ad4f9e682c47f82d9351c972a))


### Bug Fixes

* make desktop executable discovery platform-aware ([f35db2a](https://github.com/svchord/siyuan-devtools/commit/f35db2a6091c1c112234c640ee4128b13abb50f1))

## [0.3.0](https://github.com/svchord/siyuan-devtools/compare/v0.2.0...v0.3.0) (2026-11-10)


### ⚠ BREAKING CHANGES

* 用场景模型重写批量测量，页面按前端复用

### Bug Fixes

* cliPath 读 package.json 的 bin 字段，不写死 cli.js ([2dcd0f3](https://github.com/svchord/siyuan-devtools/commit/2dcd0f33f122dad377d2de785b28228a60279be2))


### Code Refactoring

* 用场景模型重写批量测量，页面按前端复用 ([837bd51](https://github.com/svchord/siyuan-devtools/commit/837bd51e3598af5575efe10bd69ca59d28ce18c9))

## [0.2.0](https://github.com/svchord/siyuan-devtools/compare/v0.1.0...v0.2.0) (2026-11-09)


### ⚠ BREAKING CHANGES

* 恢复移动端 390x844 与自定义视口的语义

### Bug Fixes

* shot 沿用会话里 --device 指定的机型 ([6d203b1](https://github.com/svchord/siyuan-devtools/commit/6d203b107ce0dc3faddb87c98e51a32732bd8d75))
* 会话状态持久化，设备模拟在 reload/audit/shot 上也生效 ([8088adb](https://github.com/svchord/siyuan-devtools/commit/8088adb6831129355be43992ecc11a5f4feb551e))
* 修好 --flag=value、-- 字面量分隔与全局选项剥离 ([2a70520](https://github.com/svchord/siyuan-devtools/commit/2a70520319176392f0518d42201f5efb661fb373))
* 修掉一批会静默产出错误结果的历史遗留 ([b2ae2f8](https://github.com/svchord/siyuan-devtools/commit/b2ae2f819e438d589e028c52bc190bdbd982b0af))
* 修正 playwright-core cli 定位，避免发布后不可用 ([cc00e40](https://github.com/svchord/siyuan-devtools/commit/cc00e4032a72f3d02a29ce20dc727f0715dc2167))
* 修正明暗/密度/就绪判断，并加入测量格矩阵 ([00f90be](https://github.com/svchord/siyuan-devtools/commit/00f90be8a97909f891b9f39e9f91cb2805598a29))
* 对比度不再把现代颜色函数算成错值，读数不再静默返回空 ([707cfb2](https://github.com/svchord/siyuan-devtools/commit/707cfb2c04c461ed4ce917ddfaff046a34d54b3b))
* 恢复移动端 390x844 与自定义视口的语义 ([d5ed8e5](https://github.com/svchord/siyuan-devtools/commit/d5ed8e587261c9e37d2ab836ca91c720bbbc0ed4))
* 移动端补设备模拟，令牌拼错不再静默通过 ([89b6717](https://github.com/svchord/siyuan-devtools/commit/89b67177a7d8c01dd778d58ed1f0d193490b333d))
* 计划校验拦住「字段放错步骤」，contrast 步骤补上 ratio ([ff5c3de](https://github.com/svchord/siyuan-devtools/commit/ff5c3de6c116762a03818e3fed91e72587c52ba4))


### Performance Improvements

* shot 与 reload 改用 CDP 就地切设备，不再重开浏览器 ([d9cd83a](https://github.com/svchord/siyuan-devtools/commit/d9cd83a2af48c0c855aa606d40642bebb541286d))
