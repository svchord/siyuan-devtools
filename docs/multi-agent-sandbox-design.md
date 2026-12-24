# 多 Agent 并发隔离与沙盒工作空间方案

> 文档状态：**已落地实现**（按本文方案实施，并根据实机验证修正一处细节：`conf/appearance` 改为复制而非链接，原因见 7.2；`uid` 随机前缀留作后续可选加固未实施）。
>
> 适用版本：`siyuan-devtools` v0.7.0（设计基线）；配套 `vite-plugin-siyuan`（源码核对于 `D:\Code\vite-plugin-siyuan`）与本地思源 3.9.0。
>
> 本文区分两部分事实：**当前代码与宿主现状**（已从源码核实）与**拟实现的目标设计**（新增工具、参数与流程）。

---

## 1. 结论速览（TL;DR）

多个 agent 并发调用 `siyuan-devtools` 会错乱，根因不在单一工具，而是三层共享叠加：**MCP 会话状态跨进程不隔离、`electron` 目标复用同一桌面窗口、思源内核通过 WebSocket 向所有连接页面广播配置/插件/存储/刷新事件**。

最终定稿方案的核心是四句话：

1. **隔离单位下沉到"内核 + 影子工作空间"，不押注于 Electron 客户端多开**：每个并行 agent 使用独立 `git worktree`、独立影子工作空间目录、独立 `SiYuan-Kernel.exe serve` 内核端口和独立 Chrome（`target:"browser"`）页面。
2. **主题与插件配置靠"克隆配置、链接资源"保留，不靠共用内核**：从源工作空间复制清理后的 `conf.json` 与 `data/storage/petal/`（插件开关与插件配置），链接字体/图标/背景资源；正在开发的插件/主题产物直接写进本沙盒私有安装目录（不共享链接）。
3. **`siyuan-devtools` 管环境，子代理管构建（watch）**：MCP 自动派生沙盒、拉起并回收沙盒内核、开关浏览器页面；**不托管 `vite build --watch`**。子代理用自己的 shell 后台任务启动 watch（环境变量由沙盒工具返回），天然保持单一控制面、日志透明、不会重复拉起进程。
4. **桌面客户端显式化，并行与串行验收分阶段**：新增显式幂等的 `launch_client` 工具负责启动/连接真实桌面客户端；`new_page` 不再隐式拉起桌面客户端或内核。并行阶段由 worker 在各自沙盒中用 `browser` 页面自验；合并代码后由主 agent 通过 `launch_client` 对桌面客户端做一次**串行统一验收**。

---

## 2. 背景与根因分析（当前代码现状）

### 2.1 MCP 会话 / 进程层：队列与页面选择只在单进程内有效

- `TaskRunner` 队列（`src/utils/TaskRunner.ts`）和 `ToolHandler` 的并发路由（`src/ToolHandler.ts:59-77`）只在**同一个 `McpContext`** 内生效。`evaluate_script`（`src/tools/script.ts:30`）、`emulate` / `resize_page`（`src/tools/emulation.ts:34,45`）声明的 `exclusive` 也只锁当前进程/上下文。
- 两个 agent 各自启动 stdio MCP，或使用不同的 `sdc --session-id`，属于**不同进程的不同 daemon/`McpContext`**，彼此没有任何互斥。
- 页面工具的 `pageId` 可省略，缺省解析到全局 `selectedId`（`src/ToolHandler.ts:90`）；而 `new_page`（`src/McpContext.ts:496`）和 `select_page` 都会修改 `selectedId`，共享 daemon 时必抢页面。
- `pageId` 和 `uid` 在每个进程中均从 1 开始编号（`src/McpContext.ts:34-35` `nextPageId = 1`、`nextSnapshotId = 1`；`uid` 形如 `${snapshotId}_${seq}`，见 `src/SnapshotStore.ts`）。两个会话都可能存在 `pageId: 1`、`uid: 1_1`，一旦混用其他会话日志中的 `uid`，会在本进程 `SnapshotStore` 中**静默命中另一个元素**，而不是报 `STALE_UID`。

### 2.2 页面 / 窗口层：`electron` 目标没有独立窗口可言

- `newElectronPage`（`src/McpContext.ts:364-419`）不会新建窗口，而是调用 `waitForAppPages` 把调试端口上所有 `/stage/build/app/` 窗口全部认领进当前 `PageRegistry`，再挑选一个返回。多个 agent 各自调 `new_page`，拿到的是**同一个真实桌面窗口**。
- `ensureElectron`（`src/BrowserManager.ts:438-514`）在已有连接或 attach 成功时直接返回连接，**不校验 `args.workspace` 是否与已打开工作空间一致**（`workspace` 只在 launch 路径 `src/BrowserManager.ts:493` 生效）。
- 同一窗口被并发驱动时，DOM、样式表 `<link>`、Protyle 焦点与选区、无目标 `type_text` 的输入落点全部共享。
- Electron launch 模式 `resize_page` / `emulate(viewport)` 调用 `BrowserWindow.setContentSize` 改真实 OS 窗口尺寸（`src/drivers/PageDriver.ts:223-228`）；attach 模式 `bringToFront` 按窗口标题激活系统窗口，找不到精确匹配时回退到第一个 `SiYuan` 进程窗口（`src/drivers/PageDriver.ts:301-309`、`src/utils/windowActivation.ts`）。
- Electron 原生 `window.alert/confirm/prompt` 走主进程同步原生窗口，不触发 CDP `dialog` 事件且会阻塞调试端口（见 `README.md` 弹窗说明），在共享客户端下会卡死其他 agent 的调用。

### 2.3 内核 / 工作空间层：`browser` 和 `isolatedContext` 也躲不掉

`isolatedContext` 在 `src/BrowserManager.ts:208-229` 中对应 `browser.newContext()`，只隔离**浏览器原生** cookie、`localStorage`、IndexedDB。但思源 3.9 的核心状态大多存在内核侧并通过 WebSocket 同步：

- **`window.siyuan.storage` 在内核不在浏览器**：思源核心前端产物（`stage/build/app/common.*.js`）中浏览器原生 `.localStorage` 引用为 0；`window.siyuan.storage` 从 `/api/storage/getLocalStorage` 读取（对应工作区 `data/storage/local.json`），修改后内核通过 WS `setLocalStorageVal` / `setLocalStorageVals` 广播到**所有已连接页面**。
- **内核 WS 广播直接作用于每个页面内存与 DOM**：主 WS 消息分发（前端 `main.*.js` 的 `msgCallback`）包含：
  - `setAppearance` / `settingChanged` / `setConf`：任何窗口通过设置面板或内核 API（如 `/api/setting/set`、`/api/setting/setAppearance`）修改外观，内核写入 `conf/conf.json` 并广播，其他页面的 `emulate(theme)` 直接被覆盖；`setConf` 还会整体替换 `window.siyuan.config`。
  - `reloadui`（小写）：内核 `util.ReloadUI()` 调用 `BroadcastByType("main", "reloadui", ...)`，前端收到后保存布局并执行 **`window.location.reload()` 整页刷新**。前端 WS 均以 `type=main` 连接（URL 形如 `/ws?app=<appId>&id=<连接id>&type=main`），桌面端窗口和 `browser` 页面都会收到。
  - `reloadPlugin`、`setConf(bazaar.petalDisabled)`：插件启停与热重载同步影响所有页面的插件实例。
  - `setSnippet` / `reloadInlineStyles`：代码片段对所有页面生效。
  - `openFileById` / `reloaddoc` / `removeDoc` / `closeBox` / `transactions`：通过内核 API 打开文档会让其他窗口跳转聚焦；文档事务进入同一个内核数据库并同步到所有客户端。
- **外观 override 的状态漂移**：`AppearanceController` 只在 `navigate_page` 流程中回放 override（`src/McpPage.ts:406` → `reapplyOverrides()`，`src/page/AppearanceController.ts:177-183`）。内核广播触发的整页刷新绕过了 `navigate_page`，刷新后页面回到 `conf.json` 的外观，而 Node 侧 `overrides` 仍保留旧值。
- **插件持久化数据共享在工作区**：`data/storage/petal/petals.json` 记录插件启用状态，各插件 `saveData` 数据位于 `data/storage/petal/<插件名>/`。主题与外观配置位于 `conf/conf.json` 的 `appearance`；开发主题位于 `data/themes/<name>`，插件代码位于 `data/plugins/<name>`，代码片段位于 `data/snippets/`。

### 2.4 为什么不能靠"客户端多开"或"共用工作空间"解决

- **同一工作空间目录不能被两个内核同时打开**：工作区根目录 `.lock` 锁和 `temp/*.db`（SQLite）是内核级互斥。
- **思源桌面客户端（Electron）官方包不支持多开独立进程**：本机 3.9.0 `electron-dist/main.js` 中，`initializeProcessIdentity()` 在 `app.requestSingleInstanceLock()` 之前调用 `app.setPath("userData", path.join(app.getPath("appData"), app.getName() + "-Electron"))`，覆盖命令行 `--user-data-dir`；硬编码的 `userData` 使第二个进程拿不到单实例锁而直接退出。
- **思源 3.9 自带的"多开"是单 Electron 进程多窗口/多内核**：已有实例运行时执行 `SiYuan.exe --workspace=<另一目录> --port=<端口>`，会通过 `second-instance` 交给已有进程，在同一 Electron 进程内启动新内核并新开主窗口（`openLocalTarget` → `initKernel` + `initMainWindow`）。这会让所有窗口共用同一个 `DevToolsActivePort` 和默认 session，且触发 `newElectronPage` 认领全部主窗口的问题，**适合人办公多窗口，不适合多个 MCP agent 并发**。
- **绕过硬编码 `userData` 做 Electron 多进程需要魔改壳副本**：例如复制 `resources/app` 改 `package.json` `name`（改变 `app.getName()` 进而改变 `userData` 路径）或改 `main.js` 的 `setPath`，每个实例还要配不同 `userData`、不同影子工作空间、各自独立的 CDP 端口和独立 stdio MCP（因为单个 `BrowserManager` 只持有单个活动 `this.electron` 连接，见 `src/BrowserManager.ts:115`；默认 `DevToolsActivePort` 路径也只认默认 `userData`）。该方式维护成本高、升级思源需同步壳副本，且要处理多 OS 窗口焦点问题，性价比远低于直接多开内核。

---

## 3. 设计目标与非目标

### 3.1 目标

1. **并行隔离**：多个子代理同时改代码、跑 watch、触发内核重载广播、操作页面时，产物写入、插件激活、`reloadui` 整页刷新、`conf.json` 修改均**只影响自己的环境**。
2. **环境配置一致**：每个沙盒初始拥有与源工作空间一致的主题、外观参数、插件启停状态（`petals.json`）、插件已保存配置（`data/storage/petal/`）以及渲染相关字体/图标。
3. **保留内核广播重载**：继续使用 `vite-plugin-siyuan` 的 `/api/ui/reloadUI` 内核广播机制（已验证其它重载方式在当前场景不可用），`vite-plugin-siyuan` **零代码改动**。
4. **全流程自动化**：子代理不需要手工查端口、手工写环境变量或手工准备目录；调用一个工具拿到沙盒信息和可直接执行的 watch 命令即可。
5. **桌面端收口验收**：并行阶段不依赖、不干扰用户桌面客户端；合并代码后由主 agent 在单一桌面客户端上串行验收 Electron 壳环境。

### 3.2 非目标

- `siyuan-devtools` **不托管**用户的 `vite build --watch` 等构建进程（不提供 watch 启停/日志工具）。
- 不支持同一工作空间目录被多个内核同时打开。
- 不修改思源官方安装目录，不通过魔改壳实现 Electron 多进程多开。
- 不替代宿主（Orca / Claude Code / Kimi Code 等）管理子代理自身的生命周期与后台 shell 任务。

---

## 4. 总体架构与职责分层

```text
每个并行子代理（Worker i，拥有自己的 git worktree）
│
├─ [构建层：子代理自己拥有]  shell 后台任务运行 pnpm vite build --watch
│      env 来自 sandbox_start 返回值（SIYUAN_PORT / SIYUAN_THEME_DIR / SIYUAN_PLUGIN_DIR）
│      产物写入本沙盒私有目录 <sandboxWs>/data/themes|plugins/<name>（真实目录，非共享链接）
│      重载请求发给本沙盒端口 /api/ui/reloadUI ──▶ 内核只向本端口 WS 会话广播 reloadui
│
├─ [思源运行时层：siyuan-devtools 拥有]  sandbox_start / sandbox_stop（随 MCP 会话回收）
│      影子工作空间 <tmp>/siyuan-devtools-sandboxes/<id>/ws
│        ├─ 复制：conf.json（已清理）+ data/storage/petal/ + 1 个小测试笔记本
│        ├─ 复制：conf/appearance 字体/图标/语言包等（不能链接，内核拒绝跨工作区 conf/ 符号链接）
│        └─ JUNCTION：data/assets 与 data/ 下不开发的背景插件/主题（只读）
│      独立内核进程：SiYuan-Kernel.exe serve（独立端口 + 独立 --home-dir + --fixed-port=false）
│
└─ [浏览器层：siyuan-devtools 拥有]  new_page({ target: "browser", url: frontendUrl })
       每个子代理独立 stdio MCP 进程 ──▶ 各自独立 Chrome（独立临时 profile + --remote-debugging-pipe）
       页面显式绑定 pageId 操作；沙盒回收时关闭页面并退出沙盒内核

主代理（合并后，串行阶段）
└─ launch_client（显式调用、幂等）──▶ attach 或 launch 真实 SiYuan.exe 桌面客户端
     拿到主窗口 pageId / kernelUrl ──▶ 对合并后的统一环境做单线程桌面壳验收
```

**职责边界一句话**：`siyuan-devtools` 拥有"沙盒工作空间目录、沙盒内核进程、浏览器页面"的生命周期；子代理拥有"自己 worktree 里的构建 watch 进程"的控制权；主代理独占"真实桌面客户端"的串行验收。

---

## 5. 核心决策与 `chrome-devtools-mcp` 对照

### 5.1 关键决策理由

- **为什么用独立内核而不是共享内核 + `isolatedContext`**：内核 WS 广播（外观、插件、`window.siyuan.storage`、`reloadui`）和工作区落盘状态都按内核进程组织，浏览器侧无法隔离。要让内核广播照跑又不串人，接收者边界就必须是不同内核进程。
- **为什么沙盒之间不共享被开发包的安装目录**：`vite-plugin-siyuan` watch 的 `outDir` 固定为 `<ws>/data/<themes|plugins>/<name>`，禁止外部指定 `outDir`。如果两个沙盒把 `<name>` JUNCTION 到同一处，即使内核不同、刷新不互串，两个 `vite build` 仍会**同时写同一个物理目录**，后写覆盖先写，且可能读到写了一半的文件。因此：**正在 watch 的 `<name>` 必须是本沙盒私有实目录；只有不参与本沙盒构建的背景插件/主题可以链接共享**。
- **为什么 watch 由子代理而非 MCP 托管**：子代理本身具备宿主原生的 shell 后台任务能力（启动、读输出、停止、重启）。若 MCP 托管，会产生两个控制面（MCP 句柄 vs 子代理 Bash 工具），容易出现子代理重复再跑一个 `vite build --watch` 互相覆盖产物；还需要额外给 MCP 增加 `watch_start/stop/logs` 工具面。交给子代理 shell 后，控制权唯一、日志原生可读、生命周期互不绑架。即使 MCP 回收沙盒停掉内核后仍有残留 watch，它请求的也只是已关闭的 loopback 端口，**不会串到任何其他内核**。
- **为什么桌面客户端要拆出 `launch_client`**：桌面客户端是被测应用且带全局单实例锁，拉起它会占用 OS 窗口/工作空间锁；与 `new_page`（页面级操作）耦合会导致隐式拉起和 attach 忽略 `workspace`。拆成显式工具后，还可以通过宿主 **MCP 工具白名单**直接不发给 worker——在协议层面杜绝 worker 触碰桌面客户端。

### 5.2 与 `chrome-devtools-mcp`（v1.17.0，已核对源码）对照

| 维度 | 上游 `chrome-devtools-mcp` | 本方案（`siyuan-devtools`） |
|---|---|---|
| stdio server 模型 | 一客户端一 stdio server 进程（`src/bin/chrome-devtools-mcp-main.ts`），关闭 stdin/信号触发清理（5 秒强退兜底） | 一致（现有 `src/index.ts` 已是同一模式） |
| 浏览器拉起 | `BrowserManager` 自动 `puppeteer.launch`（`pipe: true` 管道 CDP）；`--isolated` 用独立临时 `user-data-dir`（默认固定 profile 目录 `~/.cache/chrome-devtools-mcp/chrome-profile` 只能单浏览器使用） | Chrome 仍由 `BrowserManager` 自动 launch（`chromium.launch`，Playwright 默认独立临时 profile + `--remote-debugging-pipe`），每子代理一个独立 Chrome 实例 |
| 被测客户端拉起 | Chrome 即被测目标，浏览器拉起是内建职责；`--browser-url` / `--autoConnect` 显式 attach 共享浏览器 | **区分浏览器与被测桌面壳**：Chrome 自动 launch；思源桌面客户端拆为显式 `launch_client` 工具，`new_page` 不隐式拉起 |
| 环境隔离单位 | `--isolated` 临时 profile、`isolatedContext`（incognito，隔离 cookies/storage）；不做源 profile 配置克隆 | **影子工作空间（克隆外观/插件配置）+ 独立内核端口 + 独立 Chrome**；上游不需要后端隔离，思源必须隔离内核 |
| 页面路由与并发 | `pageIdRouting` 默认 `true`（强制 `pageId` 路由）；`TaskRunner` 队列（`page`/`exclusive`/`none`）只在单 `McpContext` 内；不做跨进程锁与页面归属保护 | 进程 + 沙盒 + 内核物理隔离，无需跨进程锁；worker 规则强制显式 `pageId`、只用本会话返回的 `pageId`/`uid`；保留进程内 `TaskRunner` 防同页交错 |
| 构建 watch 与重载 | 不启动、不托管用户 dev server；有 `NetworkOverrideManager` 做网络响应覆盖；重载用 Vite dev server 自身 `ws` 只推给订阅页面 | **同样不托管构建 watch**（子代理 shell 控制）；保留思源内核 `reloadUI` 广播，靠**独立内核端口边界**保证广播只到达自己的页面 |
| daemon / session | CLI daemon 按 sessionId 分进程（不同 socket/PID 文件），同 daemon 内多个 socket 请求共享一个 `McpServer`（私有 `invoke_tool` 协议，非 MCP JSON-RPC）；靠 Unix socket 权限 / Windows 命名管道 ACL 保护，`stop` 无 token | 维持现有 stdio 与 `sdc` 结构不变；多 agent 沙盒推荐使用独立 stdio MCP（进程即隔离边界），不依赖多 daemon attach 同一桌面端 |
| 生命周期回收 | MCP `close()` 关 `BrowserManager` 管理的浏览器（attach 的不关）；daemon 支持 `idleTimeout` | MCP 会话关闭自动回收沙盒 Chrome 页面和自己启动的沙盒内核（`/api/system/exit` + 超时强杀 + 删临时目录）；watch 由子代理后台任务自行回收；attach 的真实桌面客户端不退出 |

**一句话定位**：本方案沿用了上游"进程/实例隔离为主、队列路由为辅、不管构建进程"的骨架，额外补上了思源领域特有的两层——**内核沙盒派生（隔离后端广播）**和**桌面客户端显式生命周期工具（隔离单实例壳）**。

---

## 6. 工具接口设计（拟实现）

> 遵循仓库约定：工具 schema 定义在 `src/tools/`（由 zod schema 自动派生 CLI 参数），同步更新 `README.md` 与 `skills/siyuan-devtools/`。

### 6.1 `sandbox_start`：派生影子工作空间并启动独立内核

只负责"环境"（沙盒目录 + 沙盒内核），**不启动 watch、不开桌面客户端**（是否顺带开页面见下方说明，推荐职责纯粹、页面由 `new_page` 打开）。

参数 schema（建议）：

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `worktree` | `string` | 建议传 | 子代理 worktree 绝对路径，用于确定被开发包名称、生成 `watchCommand`、作为后续运行提示 |
| `sourceWorkspace` | `string` | 否 | 配置来源工作空间，默认取 `findLastSiyuanWorkspace()`（思源上次默认工作空间） |
| `kind` | `"theme" \| "plugin"` | 否 | 被开发包类型；缺省按 `<worktree>/public/theme.json` 或 `plugin.json` 推断 |
| `packageName` | `string` | 否 | 被开发包目录名；缺省读清单 `name`（与 `vite-plugin-siyuan` `readName` 对齐） |
| `notebookIds` | `string[]` | 否 | 要复制的笔记本 ID 列表；缺省自动挑选源工作空间中体积最小的 1 个可用笔记本 |
| `linkDirs` | `string[]` | 否 | 额外只读 JUNCTION 的 `data/` 子项（默认已包含 `assets` 及背景主题/插件） |
| `timeout` | `number` | 否 | 内核启动与归属校验超时 ms，默认 `60000` |

返回结构（`structuredContent` 与 JSON `content`）：

```json
{
  "sandboxId": "9f3c2a...",
  "port": 16801,
  "workspaceDir": "C:\\...\\Temp\\siyuan-devtools-sandboxes\\9f3c2a\\ws",
  "kernelUrl": "http://127.0.0.1:16801",
  "frontendUrl": "http://127.0.0.1:16801/stage/build/desktop/",
  "kind": "theme",
  "packageName": "Rem Craft Dev",
  "installDir": "C:\\...\\ws\\data\\themes\\Rem Craft Dev",
  "env": {
    "SIYUAN_PORT": "16801",
    "SIYUAN_THEME_DIR": "C:\\...\\ws\\data\\themes",
    "SIYUAN_PLUGIN_DIR": "C:\\...\\ws\\data\\plugins"
  },
  "watchCommand": "SIYUAN_PORT=16801 SIYUAN_THEME_DIR='...' SIYUAN_PLUGIN_DIR='...' pnpm vite build --watch",
  "logs": {
    "kernel": "C:\\...\\kernel.log"
  }
}
```

说明：
- `env` 同时给出两个目录变量是安全的：`vite-plugin-siyuan` 的 `resolveInstallDir` 只读取当前 `kind` 对应的那一个（`SIYUAN_THEME_DIR` 对应 theme，`SIYUAN_PLUGIN_DIR` 对应 plugin）。
- `watchCommand` 生成 Bash 兼容的一行前缀赋值命令（子代理的 Bash 工具在 Windows 上走 Git Bash），路径用单引号包裹；若配置了 Windows PowerShell 用法可在 `README` 附说明。
- 同一 `worktree` 重复调用 `sandbox_start` 的默认策略：默认每次新建独立沙盒（互不共享）；如提供幂等参数（如 `name`/`key`），则按 `key` 复用已有沙盒，避免误建多份。**初版建议简单语义：一次调用一个新沙盒，由 `sandboxId` 管理生命周期。**

### 6.2 `sandbox_stop`：回收指定沙盒

- 参数：`sandboxId`（必填）。
- 行为：
  1. 关闭注册在该沙盒名下的 `browser` 页面（走内部释放逻辑，避免触发对外 `close_page` 的 `LAST_PAGE` 限制，见 8.3）；
  2. 停止该沙盒内核（优雅退出 + 超时强杀）；
  3. 删除临时沙盒根目录（带重试）；若清理超时未删净，返回 `cleanupPending: true` 与残留路径供后续清理，在 `McpContext.close()` 路径上只记录日志不抛异常。
- **不杀任何 watch 进程**（MCP 不拥有 watch）。若检测到沙盒安装目录之后又被写入（无内核后重建了目录），不影响回收目录本身的删除（Windows 上若文件被占用会走重试与延迟清理兜底）。

### 6.3 `launch_client`：显式启动/连接真实桌面客户端（幂等）

负责真实 `SiYuan.exe` 桌面客户端环境，供单 agent 桌面调试或主 agent 串行验收使用。

参数 schema（建议）：

| 参数 | 类型 | 说明 |
|---|---|---|
| `workspace` | `string` | 可选：期望打开的工作空间路径；attach 已运行客户端时校验一致性 |
| `timeout` | `number` | 可选：启动/连接与主窗口就绪超时，默认沿用现有 `READY_TIMEOUT_MS`（20s） |

行为：
1. 优先按现有逻辑 attach（显式 `electronEndpoint` 优先，否则 `DevToolsActivePort` 并验证 `/json/version`）；
2. attach 成功时校验目标客户端 `workspaceDir`（可通过页面信息或 `/api/system/getWorkspaceInfo` 获取）与传入 `workspace` 是否一致：不一致报 `WORKSPACE_MISMATCH`（不再像现在 `ensureElectron` 那样静默忽略 `workspace`）；
3. 没有可 attach 客户端且未检测到运行中的思源进程时，复用现有 `launchElectron`（`--remote-debugging-port=0`）启动；若已有运行中进程但无调试端口，返回现有 `ELECTRON_ATTACH_REQUIRED` 并提示先关闭或指定调试端口；
4. 复用/整理现有主窗口注册逻辑，确保主窗口已注册并返回其 `pageId`；
5. 从主窗口 URL 解析真实内核 origin 记为 `kernelUrl` / `kernelPort`（注意：现有 `launchElectron` 传给内核的 `--port` 来自 `findFreePort()` 而非 6806，6806 仅是内核 `--fixed-port` 的附带代理，必须从实际页面 URL 取真实端口），并把 `kernelUrl` 缓存在 `McpContext` 供后续 `browser` 页面缺省使用。

返回结构示例：

```json
{
  "mode": "launch",
  "page": { "pageId": 1, "url": "http://127.0.0.1:16888/stage/build/app/" },
  "workspaceDir": "D:\\Document\\siyuan",
  "kernelUrl": "http://127.0.0.1:16888",
  "kernelPort": 16888
}
```

生命周期约定：attach 的桌面客户端在 MCP 退出时只断开连接、**不退出用户客户端**；`launch_client` 本次 launch 拉起的客户端沿用现有 launch 关闭语义（或保持现有 `BrowserManager.closeElectronConnection` 行为，与 README 当前"launch 模式关闭 MCP 时关闭本次启动的桌面端"保持一致——实现时与现有 README 契约对齐并在文档写明）。

### 6.4 `new_page` 行为调整：去掉隐式拉起桌面端

目标行为：
- **`target: "browser"`**：
  - 传了 `url` → 校验后直接使用；
  - 未传 `url` → 优先用 `McpContext` 已缓存的 `kernelUrl`（来自本会话 `launch_client`），否则用配置端口（`SIYUAN_PORT` / `--port` / 默认 6806）拼标准入口；
  - 若目标 URL 不可达 → **直接报错，不再调 `ensureElectron` 拉起桌面客户端**（移除 `src/BrowserManager.ts:554` 的 `this.ensureElectron` 兜底），错误码 `SIYUAN_SERVER_UNAVAILABLE`，`message` 明确指引：`内核不可达：请先调用 launch_client 启动桌面客户端，或调用 sandbox_start 启动沙盒内核`。
- **`target: "electron"`**：
  - 仅连接当前 `BrowserManager` 已建立的 Electron 连接，或尝试 attach 已在运行的可调试客户端（不自动 launch）；
  - 无可连接客户端 → 返回错误码 `CLIENT_NOT_RUNNING`，`message` 明确指引：`未检测到可连接的桌面客户端：请先调用 launch_client`。

**迁移说明**：这属于默认行为变更（当前默认 `new_page` 会自动拉起客户端）。当前版本为 `0.7.0`（0.x 阶段），建议直接改为新语义 + 提供带明确行动指引的错误码/消息。LLM 收到 `CLIENT_NOT_RUNNING` / `SIYUAN_SERVER_UNAVAILABLE` 后会自动补调 `launch_client` 再重试，过渡成本低；同时更新 `README.md` 和 `skills/siyuan-devtools/SKILL.md` 的"基本流程"为两步：`launch_client`（或沙盒）→ `new_page`。

### 6.5 多 agent 下的工具权限配置

- **子代理（Worker）**：使用自己的 stdio MCP 进程，宿主 MCP 工具白名单中只开放页面/调试工具和 `sandbox_start`/`sandbox_stop`（或不开沙盒工具而由编排脚本预建），**不开放 `launch_client`**。推荐子代理 `target` 固定 `browser`（`SIYUAN_DEVTOOLS_TARGET=browser` 即可，仅影响 `new_page` 缺省 target，最终仍靠白名单保证不能调 `launch_client`）。
- 若宿主不支持 MCP 工具白名单，后续可在 server 侧补一个简单的 `--tools` / `--exclude-tools` 配置过滤注册列表（小改动，非本方案必需前置条件）。
- **主代理（串行验收）**：开放全部工具（含 `launch_client`），在合并后串行执行。

---

## 7. 影子工作空间派生规则

设源工作空间为 `sourceWs`（如 `D:\Document\siyuan`），沙盒根目录 `sandboxRoot` 位于系统临时目录下 `os.tmpdir()/siyuan-devtools-sandboxes/<uuid>/`（与 `ArtifactStore` 使用系统临时目录的习惯一致）：

- `sandboxWs = <sandboxRoot>/ws`（作为 `--workspace`）
- `sandboxHome = <sandboxRoot>/home`（作为 `--home-dir`，隔离 `~/.config/siyuan` 下的 `workspace.json`、`port.json`、全局配置，防止污染主环境记录导致 `findLastSiyuanWorkspace` 偏移）

### 7.1 复制（小文件、可变配置，保证环境一致）

| 来源 | 目标 | 处理规则 |
|---|---|---|
| `conf/conf.json` | `<sandboxWs>/conf/conf.json` | **必须清理**：`sync.enabled = false`（防云同步/拉取）；删除 `uiLayout` 字段（让内核初始化默认布局，避免引用未复制的文档 ID 触发批量开关标签）；`accessAuthCode = ""`（同时内核启动参数传 `--accessAuthCode ""` 双保险） |
| `data/storage/petal/` 整个目录 | `<sandboxWs>/data/storage/petal/` | 完整复制（`petals.json` 插件启停状态 + 各插件 `saveData` 配置目录）；沙盒后续各自改写互不干扰 |
| 测试笔记本目录 `data/<boxId>/` | `<sandboxWs>/data/<boxId>/` | 保留原目录名（即原 notebook ID），连带笔记本内部 `.siyuan/` 配置复制；默认自动挑选 `data/` 下匹配笔记本 ID 命名格式（如 `/^\d{14}-[a-z0-9]{7}$/`）且目录体积最小、非加密的 1 个笔记本，或由 `notebookIds` 指定 |

补充说明：
- `conf.json` 从磁盘读取的是源工作空间最近一次落盘的配置；若源桌面客户端内存里有刚改未落盘的配置，沙盒拿到的是磁盘快照（属可接受基线，文档注明即可）。
- `data/storage/local.json`（`window.siyuan.storage`）**默认不复制**：避免旧缩放比例（`LOCAL_ZOOM`）或失效文档滚动位置影响测量可复现性；如确有插件强依赖特定 `local.json` 键，可后续加 `includeLocalStorage: true` 选项。

### 7.2 `conf/appearance` 复制（实机修正）与 JUNCTION 链接（只读 `data/` 资源与背景包）

- **`conf/appearance` 子目录用复制（`fs.cp`），不用链接**：覆盖 `fonts`、`icons`、`emojis`、`covers`、`langs`、`themes`、`boot` 及源目录下其它实际存在的子目录（本机约 40MB，NVMe 复制几十毫秒）。
  - **实机验证发现的内核限制**：思源内核 `util.IsSensitivePath` 对"工作空间外的路径"会解析符号链接后的真实路径并套用敏感目录黑名单（含 `conf/`）。若把沙盒 `<ws>/conf/appearance/langs` JUNCTION 到源工作区 `<src>/conf/appearance/langs`，`/appearance/langs/zh-CN.json` 返回 **HTTP 403**，前端启动直接失败在 `stage=language`（`思源启动失败：加载语言包`）。复制为沙盒自身 `ws/conf/` 内的实文件后，路径属于本工作空间且内容不再写回源工作区，实测主题 CSS、语言包与插件全部正常加载。
  - 未在源工作空间出现的 `conf/appearance` 子项不创建，内核自动回退到安装目录内置 `<resources>/appearance/` 资源。

Windows 下 `data/` 链接使用目录联接（`fs.symlinkSync(target, linkPath, 'junction')`，无需管理员权限），POSIX 使用 `'dir'` 符号链接（符号链接不可用时回退目录复制）：

- `data/assets`：供文档内图片/附件引用展示。**使用约定：沙盒内不要在链接的 `data/assets` 上测试上传新附件**（写入会落到真实工作空间 `data/assets`）；需要测上传的沙盒传 `linkAssets:false` 跳过链接；
- **所有非本沙盒开发的背景主题和插件目录**：遍历 `sourceWs/data/themes` 和 `sourceWs/data/plugins` 的子目录，除 `packageName`（本沙盒正在 watch 的包）外全部链接到沙盒对应目录下。这样第三方主题/插件都在，环境表现与主工作空间一致，但没有构建进程往它们里面写文件；
- `data/emojis`、`data/icons`、`data/templates` 等若存在且被文档/主题引用，也可按需链接（保持只读使用）。

### 7.3 必须留空（不链接）的目录

- 本沙盒正在开发的 `<packageName>` 对应的 `<sandboxWs>/data/themes/<packageName>`（或 `data/plugins/<packageName>`）**不预先创建为链接**；
- 只需确保**父目录** `<sandboxWs>/data/themes` 和 `<sandboxWs>/data/plugins` 已通过 `mkdirSync(..., { recursive: true })` 创建存在——因为 `vite-plugin-siyuan` 的 `resolveInstallDir` 对显式 `SIYUAN_THEME_DIR`/`SIYUAN_PLUGIN_DIR` 只检查父目录 `existsSync`，`outDir` 子目录由 Vite 构建自动创建并写入真实文件。

### 7.4 严禁复制或链接的内容

- `.lock`（工作空间锁）；
- `temp/`（含 SQLite 索引/WAL/队列/锁；内核启动会根据沙盒 `.sy` 自动重建）；
- `history/`（历史快照目录，体积大且非渲染必需）；
- `data/storage/recent-doc.json`、`data/storage/view-state.json`（引用未复制的历史文档，非必需）。

---

## 8. 沙盒内核启动、归属校验与生命周期回收

### 8.1 内核可执行文件定位与启动参数

- 内核路径推导：复用现有 `resolveElectronExecutable` 找到 `SiYuan.exe`（如 `<LOCALAPPDATA>\Programs\SiYuan\SiYuan.exe`），则安装 `resources` 目录为 `path.join(path.dirname(executablePath), 'resources')`，内核为 `<resources>/kernel/SiYuan-Kernel.exe`（macOS/Linux 按平台对应路径规则处理或允许 `electronPath`/配置显式覆盖）。可增加显式配置 `SIYUAN_DEVTOOLS_KERNEL_PATH` 便于测试注入。
- 端口分配：复用现有 `findFreePort()`（`src/config/electron.ts`）。
- 启动命令（通过 `spawn` 启动，记录子进程句柄，`stdout`/`stderr` 重定向追加写入 `<sandboxRoot>/kernel.log`）：

```text
SiYuan-Kernel.exe serve
  --workspace "<sandboxWs>"
  --home-dir "<sandboxHome>"
  --port "<port>"
  --wd "<resourcesDir>"
  --fixed-port=false
  --accessAuthCode ""
```

关键参数原因（均已从 `SiYuan-Kernel.exe serve --help` 和源码核对）：
- `--fixed-port=false`：**必传**。该选项默认 `true`，用于给浏览器扩展额外开启 6806 代理端口（不影响 `--port` 本身）；多内核同时跑若不加，都会去抢/代理 6806。
- `--home-dir`：隔离全局 `~/.config/siyuan` 配置目录，防止沙盒改写全局 `workspace.json` / `port.json` 影响主环境和 `vite-plugin-siyuan` 的端口自动探测。
- `--wd`：显式传入安装 `resources` 目录，确保 `appearance/langs` 一定存在（默认 `resolveWorkingDir()` 按 exe 位置 `../` 也能找到，显式传更稳）。
- `--accessAuthCode ""`：避免页面启动后停在 `/check-auth` 锁屏页。
- 不要用 Electron `launchElectron` 来启动沙盒（避免 Electron 单实例锁和 GUI 窗口），直接启动内核二进制。

### 8.2 就绪探测与归属自检（防端口 TOCTOU 串连）

`findFreePort()` 释放端口到内核绑定之间存在极小竞态窗口，且端口可能误连到别的已启动内核。因此就绪判定**不能只看 HTTP 200 或 `/api/system/status`**，必须做归属校验：

1. 循环（每 200–300ms 一次，直到 `timeout`）向 `http://127.0.0.1:<port>/api/system/getWorkspaceInfo` 发 `POST`；
2. 要求返回 `code === 0` 且 `data.workspaceDir` 存在，并用 `path.resolve(data.workspaceDir)` 与 `path.resolve(sandboxWs)` 规范化比较**完全相等**（Windows 注意大小写归一比较）；
3. 若超时未通过：清理本次已拉起的内核进程、尝试删除临时目录，抛 `SANDBOX_START_FAILED`（消息中附 `<sandboxRoot>/kernel.log` 尾部摘要，方便 agent 直接读到失败原因，如目录锁冲突、端口占用、资源缺失）。

### 8.3 回收顺序与实现细节

沙盒实例在 `McpContext` 中登记管理（建议新增 `src/sandbox/SandboxManager.ts`，由 `McpContext` 持有并在 `McpContext.close()` 中调用其 `closeAll()`）。

`sandbox_stop` 与 `closeAll` 的单沙盒回收顺序：

1. **先关闭沙盒页面**：遍历当前 `PageRegistry` 中属于该沙盒（创建时打上 `sandboxId` 标签，或按 `entry` 的 URL `origin` 匹配 `http://127.0.0.1:<port>`）的 `browser` 页面，调用**内部页面释放逻辑**（注销注册表、dispose 队列、`entry.dispose()`、`entry.page.close()`、`releaseContextIfUnused`），**不要调用对外 `closePage` 工具方法**，因为 `src/McpContext.ts:541` 有"不能关闭最后一个页面（`LAST_PAGE`）"的保护。MCP 整体 `close()` 时本就会 `detachAll` 并关闭全部浏览器页面，二者统一复用内部辅助函数即可。
2. **优雅退出内核**：向 `http://127.0.0.1:<port>/api/system/exit` 发 `POST`（已核实内核路由 `/api/system/exit` 存在），随后等待 `child` 的 `'exit'` 事件（超时建议 5–8 秒）。
   - 超时未退出则强杀：`win32` 执行 `taskkill /PID <pid> /T /F`（含子进程），POSIX `process.kill(-pid, 'SIGKILL')`（启动时 `detached: true` 建进程组）兜底 `child.kill('SIGKILL')`。
   - 强杀后也再短暂等待退出确认，避免 `.lock`/SQLite 句柄未释放就去 `rmSync`。
3. **删除临时目录**：`fs.rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })`。
   - Windows 下 Defender 扫描或句柄延迟释放会导致偶发 `EBUSY`/`EPERM`，`maxRetries` 重试能覆盖绝大多数情况；仍失败时在 `sandbox_stop` 返回 `{ stopped: true, cleanupPending: true, path: sandboxRoot }`，在 `McpContext.close()` 路径只记诊断日志不阻塞退出（由外层 5 秒强退兜底守护）。
4. 清理进程：`spawn` 内核时避免让它成为 detached 独立守护进程（保持为 MCP 子进程，随 MCP 崩溃退出也更容易由 OS 回收或下次启动按 PID 清理）；如额外希望防孤儿，可在 `sandboxRoot` 写入 `owner.json`（记录 MCP pid、内核 pid、创建时间）便于异常退出后的诊断或手动清理。

---

## 9. `vite-plugin-siyuan` 对接规范（子代理控制 watch）

以下行为均从本机 `D:\Code\vite-plugin-siyuan` 源码核实（`src/config.ts`、`src/session.ts`、`src/siyuan/port.ts`、`src/siyuan/workspace.ts`、`src/siyuan/activate.ts`）：

### 9.1 为什么 `vite-plugin-siyuan` 零改动即可对接

- `findKernelPort()`：若 `process.env.SIYUAN_PORT` 已设置，直接解析并探测 `http://127.0.0.1:<port>/api/system/status`；探测成功才返回，失败直接抛错（**不会 fallback 到 `port.json` 或 6806–6809 猜测**）。这避免了多内核下 `port.json` 按 PID 只取第一个 `SiYuan-Kernel` 进程而猜错端口的问题。
- `resolveInstallDir()`：若 `SIYUAN_THEME_DIR`（或插件 `SIYUAN_PLUGIN_DIR`）已设置，检查该父目录存在后直接返回 `join(resolve(dirEnv), name)`，**不再探测工作空间**。`name` 取自 `public/theme.json` 或 `public/plugin.json` 的 `name`。
- `config` 阶段即解析：watch 模式的 Vite `async config()` 钩子会立刻执行 `findKernelPort()` 和 `resolveInstallDir()` 并据此设定 `outDir`。因此**沙盒内核必须先启动就绪，再启动 `vite build --watch`**——否则 watch 在配置阶段就会报 `SIYUAN_PORT=<port> 上的思源内核没有响应`。
- `activate()` 与 `reloadUI(port)`：首轮会话 `start()` 对 theme 调 `/api/setting/setAppearance`（`themeLight` 与 `themeDark` 设为包名）、对 plugin 调 `/api/petal/setPetalEnabled`（启用为 `true`），均发往 `ready.port`（即 `SIYUAN_PORT`）；后续刷新调 `POST http://127.0.0.1:<port>/api/ui/reloadUI`，同样只作用于该端口内核。

### 9.2 启动顺序与就绪信号（子代理在 shell 里操作）

子代理拿到 `sandbox_start` 返回值后按以下顺序执行：

1. **确认沙盒内核已就绪**：`sandbox_start` 返回时已完成 `getWorkspaceInfo` 归属校验，内核已就绪。
2. **在 `worktree` 目录启动 watch 后台任务**：使用宿主 Bash 工具的后台执行能力（如 `run_in_background: true`），命令使用返回的 `watchCommand`（或显式带上返回的 `env` 执行 `pnpm vite build --watch`）。
3. **等待首轮构建与激活完成**：用后台任务输出读取工具（如 `TaskOutput`）读取 watch 输出：
   - **首轮就绪标志是 `会话就绪`**（完整行为见下条，不能等 `build #1 ready`）；
   - 看到 `failed` 或校验失败告警时先读日志修代码，不要急着开页面验收旧产物。
4. **打开沙盒页面**：调用 `new_page({ target: "browser", url: frontendUrl })`（`frontendUrl` 默认 `http://127.0.0.1:<port>/stage/build/desktop/`；要移动端就替换为 `/stage/build/mobile/` 并传 `frontend: "mobile"`）。
   - 传显式 `url` 时 `resolveBrowserUrl` 第一行直接返回该 URL，不会触发任何桌面客户端拉起，也不会连 6806；
   - 注意 `new_page` 现有校验禁止 `url` 与 `workspace` 同时传（`src/McpContext.ts:461`），这里只传 `target` 和 `url` 即可；
   - 之后所有页面工具**显式传该 `pageId`**，只用本会话返回的 `uid`。

### 9.3 首轮与后续轮刷新行为细节（影响子代理判读）

从 `src/session.ts` 核实：
- **首轮 `onWritten`**：写入产物、拷贝 README、清理多余旧产物后，若 `!ready` 则执行 `ensure()`（建 `dev` 链接 → `activate` → 若 `activation.changed` 则发一次 `reloadUI` 作为 `firstReload`）并 `return`（首轮不走普通 `flush` 广播）。
- **`onEnd` 首轮日志**：首轮就绪时打印链接信息、`activation.message` 以及 **`会话就绪，改源码会自动刷新页面`** 和预览链接；**首轮不打印 `build #1 ready`**！
- **后续轮**：源码或 `public/**` 变更 → 构建落盘 → 250ms 合并窗口 → `flush()` 调 `reloadUI(port)` → 广播 `reloadui` 整页刷新；`onEnd` 打印 `build #N ready` 或 `build #N failed`。
- 因此采用"先起 watch 并等到 `会话就绪`、再 `new_page` 开页面"的顺序，首轮 `firstReload` 广播发生在浏览器页面打开之前或刚打开时，页面通过 `getConf` 已能读到沙盒 `conf.json` 里已激活的主题/插件状态，加载到的就是最新落盘产物，时序干净。

### 9.4 为什么孤儿 watch 不会污染其他环境

若子代理在 `sandbox_stop` 之前忘了停自己的 watch：
- `vite-plugin-siyuan` watch 监听的是 worktree 源码和 `public/**`，不监听 `outDir`（且 `outDir` 在沙盒内），内核已停后它不会往任何别的内核工作区写文件；
- 后续若有源码变更触发 `reloadUI(16801)`，`callKernel` 请求已关闭的 `127.0.0.1:16801` 会连接失败（`fetch` reject）。`session.ts` 的 `chain = chain.then(...)` 没有 `.catch` 恢复，可能产生未处理拒绝或使后续 `chain` 不再执行刷新——无论如何都**只影响这个残留 watch 自己**，不会发往其他内核端口；
- 但子代理复用同一 `worktree` 重开沙盒前，仍应先用后台任务停止工具（如 `TaskStop`）确认旧 watch 已停，避免同一 worktree 跑两个 watch 互相覆盖各自的 `outDir`。推荐标准收尾顺序仍是：**子代理先停 watch → 再 `sandbox_stop`（或结束 MCP 会话自动回收）**。

---

## 10. 端到端标准流程

### 10.1 并行开发阶段（每个子代理）

前置配置：每个子代理使用自己的 stdio MCP（或各自独立的 `sdc --session-id` 且不共享页面，推荐独立 stdio MCP 最干净），工具白名单不含 `launch_client`。

1. 子代理在宿主分配给自己的 `git worktree` 中修改主题/插件源码（各 worktree 独立 `node_modules`）。
2. 子代理调 `sandbox_start({ worktree: "<自己的worktree>" })` → 得到 `frontendUrl`、`watchCommand`、`env`、`sandboxId`。
3. 子代理用自己的 shell 后台任务在 `worktree` 中运行 `watchCommand`，用 `TaskOutput` 等待出现 `会话就绪`。
4. 子代理调 `new_page({ target: "browser", url: frontendUrl })` 打开沙盒页面，拿到本 MCP 会话内的 `pageId`。
5. 子代理迭代开发：改源码 → watch 构建落盘 → 沙盒内核广播 `reloadUI` → **只有自己沙盒里的页面整页刷新**。用 `wait_for`（重试容忍导航）、`take_snapshot`（拿新 `uid`）、`get_css_styles`、`emulate`、`take_screenshot` 等验证；所有调用显式带 `pageId`。
6. 子代理自验通过后：用后台任务工具停掉自己的 watch → 调 `sandbox_stop({ sandboxId })`（或直接结束自己的 MCP 会话触发自动回收）→ 提交/汇报分支 diff 与验证结果。

### 10.2 合并与桌面端串行验收（主代理）

1. 确认所有子代理已结束 watch 并清理沙盒（主代理可用进程检查辅助确认没有遗留指向临时沙盒路径的 `SiYuan-Kernel.exe`）。
2. 主代理审查各分支真实 diff，合并到验收分支/主分支并解决冲突；将合并后的主题/插件产物统一构建部署到**同一个验收环境**（例如用户主工作空间或专用验收工作空间）。
   - 不要为每个沙盒分别拉一个桌面客户端并行验收（受 Electron 单实例锁、`second-instance` 转发与 `newElectronPage` 全量认领主窗口限制，容易互相抢窗口）。
3. 主代理在唯一一个串行会话里调 `launch_client`（可带 `workspace`）：
   - 若桌面客户端已在运行 → attach（若指定 `workspace` 会校验一致；如需加载新构建产物，在主代理串行控制下对该页面调 `navigate_page({ pageId, type: "reload" })` 刷新）；
   - 若未运行 → 由 `launch_client` 自动拉起桌面客户端并加载指定工作空间。
4. 用返回的主窗口 `pageId`（Electron `/stage/build/app/` 环境）串行执行桌面壳验收清单：明暗与紧凑密度切换、主题样式表加载、关键布局/窗口区域（标题栏、 dock、状态栏）、插件核心交互、控制台错误、关键截图。必要时配合 `emulate` 做短暂外观覆盖并在验收后复位。
5. 验收结束：`close_page` 对 electron 只解除跟踪（保留用户桌面客户端运行），`launch_client` 本次 launch 的实例按文档明确的关闭策略处理；不在验收中留下改动的全局配置（若改了就恢复源值）。

### 10.3 单 agent 非沙盒桌面调试（新交互流程）

- 以前：`new_page` 一步自动拉起/连接桌面端。
- 现在：`launch_client()`（幂等）→ 直接拿返回的主窗口 `pageId` 操作；若 agent 仍按旧习惯直接调 `new_page`，收到 `CLIENT_NOT_RUNNING` 错误后会按错误提示自动补调 `launch_client` 再继续，流程自洽。

---

## 11. 沙盒内已知副作用与配套小改动

### 11.1 内核广播刷新后的状态表现与 override 自动回放（建议配套实现）

`reloadui` 是**整页 `window.location.reload()`**，在每个沙盒内部这是预期行为（只刷自己沙盒的页面）。对被刷新的那一页本身，仍有两个正常影响：

- `uid` 代次失效（`SnapshotStore` 随主 frame 导航清理旧快照），agent 下一步若用旧 `uid` 会收到明确的 `STALE_UID`，按既有错误码重新 `take_snapshot` 即可；
- 正在执行中的 `click`/`evaluate_script`/`wait_for` 若恰逢刷新，可能报导航中断/执行上下文销毁类错误，agent 在沙盒刷新后短暂重试即可。

**建议配套小改动（消除 `emulate` override 漂移）**：
- 现状：`McpPage` 只在 `navigate_page` 后调用私有 `applyAppearanceOverrides()`（`src/McpPage.ts:406`）回放 `theme`/`density` override（`AppearanceController.reapplyOverrides()`，注意它只检查 `theme`/`density`，视口由 CDP `Emulation.setDeviceMetricsOverride` 在会话级保持，跨 reload 不失效，无需额外处理）。
- 改动：在 `McpPage.initialize` 中为 `this.page` 监听主 frame `load` 事件（或 Playwright `load` 事件），当 `isSiyuanFrontendUrl(this.page.url())` 且当前存在 theme/density override 时调用 `this.applyAppearanceOverrides()`（做好重入保护/串行化，避免连续 load 叠加）。
- 效果：沙盒内每次被内核广播 `reloadui` 自动整页刷新后，agent 之前设置的 `emulate({ theme: "dark" })` 会在页面加载完成后自动恢复，`list_pages` 的 observed `theme` 与 `overrides.theme` 保持一致。主题本身（如 `Rem Craft Dev`）已由 `activate` 写入沙盒 `conf.json`，刷新后天然保持。

### 11.2 `uid` 跨进程防撞前缀（建议顺手加固）

- 现状 `uid` 形如 `1_12`，不同 MCP 进程都从 `1` 开始分配快照代次；子代理之间互相传日志时容易拿错 `uid`。
- 建议给 `McpContext` 的 `allocateSnapshotId` 或 `SnapshotStore` 的 `uid` 拼接一个进程级短随机前缀（如 `<rand5>_<snapshotId>_<seq>`），同步更新解析 `uid` 的位置及契约快照测试。拿错别的会话 `uid` 时直接查不到句柄报 `STALE_UID`/无效句柄错误，绝不静默点错元素。

### 11.3 其他边界约定

- **沙盒隔离配置与数据，不隔离外部网络世界**：若启用的第三方插件会访问外部 API、发布服务或网络账号，沙盒中的插件仍会访问同样的外部服务；关闭 `sync.enabled` 只保证思源官方/配置的云同步不运行。
- **内核级插件（petal kernel JS）**：若未来测试的插件带 `kernel.js`（`petals.json` 中 `kernel.existed: true`），它作为沙盒内核的子进程随沙盒内核启动/退出，同样按内核端口隔离；回收时杀内核进程组/树确保内核插件子进程一并退出。
- **沙盒文件写入路径限制**：`take_screenshot` 的 `filePath` 默认只允许 cwd、系统临时目录和 `--filesystem-root`。沙盒目录在 `os.tmpdir()` 下天然在允许范围内；若子代理想把截图直接存进自己 worktree 目录，需确保该 worktree 是 MCP 进程 cwd 或通过 `--filesystem-root` 配置允许（默认走临时目录/`autoSaved` 路径最省心）。

---

## 12. 磁盘写入与性能评估

### 12.1 实测基数（本机 `D:\Document\siyuan` 实测）

- 整个 `conf/` 目录约 **43 MB**（绝大部分是 `conf/appearance` 下的字体/主题资源），而 `conf.json` 本身仅数百 KB；
- `data/storage/petal/` 仅 **33 KB**（全是 JSON 配置，插件代码在 `data/plugins` 不在这里）；
- 最小测试笔记本目录约 **144 KB**；
- 主工作空间全量文档的 `temp/*.db`（含 WAL）总计约 **22 MB**——单测试笔记本沙盒重建索引会远小于这个值。

### 12.2 单次沙盒生命周期的写盘估算

按第 7 节规则（`conf.json`/`petal` <1 MB + 复制 `conf/appearance` + JUNCTION 链接 `data/` 资源 + 不复制 `temp/`）：
- `conf.json` 与 `petal` 配置复制：< **1 MB**；
- `conf/appearance` 复制：本机约 **43 MB**（含字体/题图/语言包；不同环境按实际字体大小变化）；
- JUNCTION 元数据：几条目录记录，**KB 级**；
- 内核首次启动为 1 个小笔记本建 `temp/*.db` 及 WAL 写入放大：约 **10～50 MB** 写入；
- 删除目录本身几乎不增加数据块写入（主要是 MFT/USN 日志元数据更新）。

**合计每次"创建 + 建索引 + 删除"大约 55～95 MB 实际写盘（按本机 `conf/appearance` 大小）。**
- 每天 100 次完整沙盒建删 ≈ 5.5～9.5 GB/天 ≈ **2～3.5 TB/年**；对 1 TB NVMe TLC SSD（标称 TBW 通常 500–600 TBW）而言一年消耗在额定寿命的 **1% 量级以内**，不需要担心 SSD 寿命损伤。
- **真正的性能与稳定性变量是 Windows 实时杀毒扫描与文件句柄释放延迟**：频繁建删小文件/链接会触发 Defender 扫描，可能导致建索引变慢、删目录偶发 `EBUSY`/`EPERM`。缓解手段：
  1. 回收先 `/api/system/exit` 等进程退出再 `rmSync`（带重试）；
  2. 沙盒任务量极大时，可将沙盒根目录加入杀毒排除项或放在 Windows 11 Dev Drive（ReFS）上（可选运维优化，非默认要求）。

### 12.3 进程与内存开销

- 每个并行沙盒多一个 `SiYuan-Kernel.exe` 进程（含小型测试笔记本时内存开销相对可控，常见在数百 MB 量级，具体随加载插件/索引大小浮动）+ 每个子代理独立 stdio MCP 各自 launch 一个 Chrome 实例（Playwright 临时 profile）。
- 建议并行度按机器内存预算控制在 **2～4 个完整沙盒内核**；纯读代码、不需要跑 watch 重载验证的子任务无需单独沙盒内核。只跑浏览器只读检查且不改主题文件/插件状态的只读场景，也可共用一个内核按方案外纪律执行（本方案主要面向带 watch 重载的开发场景）。

---

## 13. 代码改动清单（模块划分建议）

> 仅为拟实现清单，当前未改动代码。实现时遵循 `AGENTS.md`：工具 schema 在 `src/tools/` 并派生 CLI；渲染级 target 差异放 `src/drivers/PageDriver.ts`；窗口/连接生命周期在 `McpContext` / `BrowserManager`；工具面变更同步 `skills/siyuan-devtools/` 与 `README.md`；使用 `pnpm`，跑 `pnpm run check`，涉及构建入口/MCP 握手/CLI 再跑 `pnpm run test:smoke`。

| 模块 / 文件 | 改动内容 |
|---|---|
| `src/sandbox/SandboxManager.ts`（新增） | 沙盒派生（复制/清理 `conf.json`、复制 `petal` 与测试笔记本、JUNCTION 背景资源、留空目标包目录）、`findFreePort`、定位 `SiYuan-Kernel.exe` 并 `spawn`（重定向日志到文件）、`getWorkspaceInfo` 归属校验、按 `sandboxId` 登记管理、`stop`/`closeAll`（内部关页 + `/api/system/exit` + 超时强杀 + `rmSync` 重试） |
| `src/tools/sandbox.ts`（新增）+ `src/tools/tools.ts`、`src/tools/toolNames.ts` | 定义 `sandbox_start`、`sandbox_stop` 的 zod schema 与 `defineTool` 处理器（`concurrency: 'exclusive'` 生命周期操作），接入工具聚合 |
| `src/tools/client.ts`（或并入 `src/tools/pages.ts`） | 定义 `launch_client`（`concurrency: 'exclusive'`），内部调 `BrowserManager.ensureElectron`（launch+attach 模式）、`McpContext` 主窗口采纳/注册、返回 `kernelUrl` 并写入上下文缓存 |
| `src/BrowserManager.ts` | `resolveBrowserUrl` 移除 `ensureElectron` 隐式兜底（改为支持传入/使用已缓存的 `kernelUrl` 与可达性检查，不可达报 `SIYUAN_SERVER_UNAVAILABLE`）；`ensureElectron` 支持区分"仅 attach 不 launch"与"允许 launch"模式供 `new_page` 与 `launch_client` 分别调用；attach 后校验工作空间一致性（`WORKSPACE_MISMATCH`）；支持内核可执行文件路径配置 |
| `src/config/electron.ts` | 增加内核二进制路径解析辅助（从桌面端可执行文件位置推导 `resources/kernel/SiYuan-Kernel.exe` 等） |
| `src/McpContext.ts` | 持有 `SandboxManager` 并在 `close()` 中先回收沙盒/关闭全部页面；支持按 `sandboxId` 关闭沙盒页面而不触发对外 `LAST_PAGE` 限制（抽出内部释放辅助函数）；维护缓存的 `kernelUrl` 供 `browser` `new_page` 缺省使用；支持页面归属标签 `sandboxId` |
| `src/McpPage.ts` | （配套）`initialize` 中监听主文档 `load` 回放外观 override（带去抖/防重入），保证 `reloadui` 后 `emulate` 恢复；`info` 或 `PageInfo` 可补充 `kernelOrigin`/`sandboxId` 便于排查 |
| `src/McpContext.ts` + `src/SnapshotStore.ts`（可选加固） | `uid` 加进程级随机短前缀并同步解析与测试 |
| `src/config/ServerConfig.ts`、`src/config/mcp-options.ts` | 如需新增可选配置（如 `kernelPath`、默认 `sandboxSourceWorkspace`），按 CLI > 配置文件 > 环境变量 > 默认值优先级接入 |
| `README.md`、`AGENTS.md`（如涉及约定变更）、`skills/siyuan-devtools/SKILL.md` 与 `references/` | 更新启动流程（显式 `launch_client` / 沙盒流程）、多 agent 并发硬规则、沙盒参数与返回、错误码、watch 由子代理 shell 启动的示例与收尾顺序 |
| `tests/` | 新增沙盒派生/清理规则单测（临时目录模拟源工作空间）、`getWorkspaceInfo` 归属校验 mock 单测、回收超时/重试单测、`launch_client` 与 `new_page` 去隐式拉起的单元测试、更新契约快照 `tests/__snapshots__/`（显式 `pnpm run test:update-snapshots` 并逐行审查 diff） |

---

## 14. 测试与验收计划

### 14.1 自动化测试

1. **单元测试（Vitest，`pnpm run check`）**：
   - 派生规则：用假源工作空间目录验证 `conf.json` 清理字段（`sync.enabled=false`、无 `uiLayout`、`accessAuthCode=""`）、`petal/` 完整复制、背景目录为符号链接/JUNCTION 而目标 `<packageName>` 不是链接、`temp/` 与 `.lock` 未被带入、最小笔记本自动挑选；
   - 内核归属自检：mock `getWorkspaceInfo` 返回错误 `workspaceDir` 时持续重试直至超时并清理进程；返回正确路径时通过；
   - 回收幂等：重复 `sandbox_stop` / `sandbox_stop` 与 `McpContext.close()` 并发触发不抛错；内核 `/api/system/exit` 超时后走强杀分支；模拟 `rmSync` 首次 `EBUSY` 重试成功；
   - `new_page` 去隐式拉起：默认端口不可达时报 `SIYUAN_SERVER_UNAVAILABLE` 且不调用 `ensureElectron` launch；`launch_client` 幂等 attach 与 `workspace` 不一致报 `WORKSPACE_MISMATCH`；
   - 外观 override 回放：模拟非 `navigate_page` 引起的页面 reload，验证 `emulate` 的 theme/density 被自动恢复。
2. **契约与冒烟**：契约快照显式更新并逐行审查；跑 `pnpm run test:smoke` 验证构建产物 MCP 握手与 `sdc` CLI（新增工具参数 schema 派生 flag 正确）。
3. **真实内核集成验证（本机思源可用时）**：编写测试脚本同时创建 2～3 个沙盒（不依赖 Electron 桌面端），各自跑内核并通过各自 `siyuan-devtools` 打开 `browser` 页面，验证：
   - 各沙盒 `conf.json` 和 `petals.json` 互相独立修改不影响彼此；
   - 对沙盒 A 调 `/api/ui/reloadUI`，沙盒 B 页面不发生导航/刷新（可通过页面计数器或 `evaluate_script` 记录 `performance.timeOrigin`/自定义 `window` 标记验证）；
   - 所有沙盒停止后对应内核进程全部退出、临时目录被删除、主工作空间 `conf.json` 与 `data/storage/petal/` 内容未发生任何变化。
   - 若真实思源/Chrome 环境不可用，在结果中明确说明未做真机验证，不假装通过（遵守 `AGENTS.md`）。

### 14.2 真机多子代理并发验收（与 `vite-plugin-siyuan` 联调）

1. 建两个 git worktree（同主题/插件不同分支或不同实验改动），两个子代理各用自己的 stdio MCP 并行执行 10.1 流程，跑 `vite build --watch` 高频改样式/代码触发 `reloadUI`。
2. 断言：
   - 双方 `theme.css`/`index.js` 写入各自的沙盒 `installDir`，互不覆盖；
   - A 每次触发刷新时，B 页面的 `window` 自定义标记和当前 `uid` 代次不受影响；
   - 双方插件首轮 `activate` 只切换各自沙盒的主题/插件状态，用户主桌面客户端（若正在运行）不刷新、主题不被切换；
   - 子代理结束后无遗留 `SiYuan-Kernel.exe` 进程与临时沙盒目录。
3. 合并两分支后在主代理串行会话用 `launch_client` 打开桌面客户端跑最终验收。

---

## 15. 分阶段落地建议

- **阶段 1（MVP：核心沙盒 + 显式客户端工具）**
  - 实现 `SandboxManager` + `sandbox_start` / `sandbox_stop` + `launch_client`；
  - `new_page` 去掉隐式拉起桌面端逻辑，加 `CLIENT_NOT_RUNNING` / `SIYUAN_SERVER_UNAVAILABLE` 清晰指引；
  - 完成 `McpContext` 沙盒回收挂钩与 `LAST_PAGE` 内部释放路径；
  - 同步 `README.md`、`skills/siyuan-devtools/`、契约快照，跑 `pnpm run check` 与 `pnpm run test:smoke`。
- **阶段 2（体验加固）**
  - `McpPage` 主文档 `load` 自动回放 `emulate` override；
  - `uid` 进程随机前缀（或先评估对现有快照格式的影响再决定是否保留原格式）；
  - 增加 `sandbox_status`（可选只读工具：返回已登记沙盒列表、端口、`workspaceDir`、内核进程存活状态与日志文件路径，便于主代理在收尾时排查残留沙盒——注意只查 MCP 自己登记的沙盒，不做 watch 管理）。
- **阶段 3（可选扩展）**
  - 面向纯只读测量场景的只读沙盒模式（利用内核 `serve --readonly=true` 降低沙盒数据写盘与意外写入风险）；
  - 宿主不支持工具白名单时的 server 侧工具过滤配置（`--exclude-tools`）。
