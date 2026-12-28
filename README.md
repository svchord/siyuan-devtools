# siyuan-devtools

面向 agent 的**思源前端 MCP server**：默认连接/启动真实思源桌面客户端（Electron），也支持用 Chrome + `playwright-core` 打开思源前端页面；提供细粒度的页面、交互、样式读取、脚本、截图与设备模拟工具。

工具面参考 [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)：工具小而确定、用 `pageId` 路由页面、优先返回语义摘要 / JSON、重资产优先给路径。

## 配置 MCP 客户端

发布包提供三个 bin（命令名与源码/产物文件名解耦：`siyuan-devtools` 命令指向 `dist/bin/siyuan-devtools-mcp.js`）：

- `siyuan-devtools`：MCP server（stdio），直接创建 `McpServer` 并持有浏览器 / 桌面客户端会话，**不经过 daemon**。包名 bin 指向 MCP，因此 `npx -y siyuan-devtools@latest` 可直接启动，不需要 `-p` 或单独指定 bin 名。
- `siyuan-devtools-cli`、`sdc`：daemon 客户端与 skill 安装器；支持 `start`/`status`/`stop`、直接调用全部页面调试工具，以及 `install --skills`。

```json
{
  "mcpServers": {
    "siyuan-devtools": {
      "command": "npx",
      "args": ["-y", "siyuan-devtools@latest"]
    }
  }
}
```

全局安装后可直接运行 `siyuan-devtools` 或 `node dist/bin/siyuan-devtools-mcp.js`。

本地开发时可直接跑：

```bash
pnpm build
node dist/bin/siyuan-devtools-mcp.js
```

要求 Node >= 22.18，以及：

- **显式客户端工具 `launch_client`**：负责启动或连接思源桌面客户端（Electron）。幂等：先按 `DevToolsActivePort`（或显式 `--electron-cdp-url` / `--electron-port`）attach 已有客户端，未运行且无占用单实例锁的进程时才 launch（固定 `--remote-debugging-port=0` 并从 `DevToolsActivePort` 读取实际调试端口）；默认工作空间读取 `~/.config/siyuan/workspace.json` 最后存在的思源工作空间。返回主窗口 `page`（含 `pageId`）、`mode`（`launch`/`attach`）、`workspaceDir` 和真实内核地址 `kernelUrl`/`kernelPort`。指定工作空间后，无法核实报 `WORKSPACE_UNVERIFIED`，不一致报 `WORKSPACE_MISMATCH`。未指定且无法核实时 `workspaceDir` 为 `null`。
- `new_page` 不启动客户端或内核。默认 `target:"electron"` 连接已运行的桌面端，未运行报 `CLIENT_NOT_RUNNING`，可随后用 `launch_client` 启动。普通会话中 Chrome 按显式 `url`、服务 `--url`、已连接的桌面内核、配置端口（默认 6806）的顺序选择地址，直接导航一次。沙盒会话遵循下文的独立路由规则。
- `target:"browser"` 本机需已安装 Chrome（默认 `channel: "chrome"`）；并行沙盒开发用 `sandbox_start` 直接拉起独立无头内核（不经桌面客户端），配合 Chrome 页面完全绕开 Electron 单实例锁。

如果本机已有思源桌面客户端在运行，但 `DevToolsActivePort` 缺失或指向失效端点，`launch_client` / `new_page` 会报 `ELECTRON_ATTACH_REQUIRED`：关闭它后调用 `launch_client` 启动（会以 `--remote-debugging-port=0` 启动并读取 `DevToolsActivePort`），或显式配置 `--electron-cdp-url` / `--electron-port`。若 `launch_client` 启动客户端后读不到有效的 `DevToolsActivePort`，会关闭刚启动的客户端并报 `ELECTRON_DEBUG_PORT_UNAVAILABLE`。

## 锁屏密码与鉴权

思源启用访问授权码时，桌面端可能停在 `/check-auth`。可先手动启动带 `--remote-debugging-port=0` 的客户端并解锁，再调用 `launch_client`。沙盒会清空派生配置的授权码，请使用可信的本机环境和测试数据。

桌面工作空间通过已连接主窗口的同源会话读取，沿用该窗口的 HTTPS 和登录状态。沙盒由服务直接核验并关闭。服务不读取个人 API Token。

## 工具

| 分类 | 工具 |
|---|---|
| 页面 | `list_pages`、`new_page`、`select_page`、`close_page`、`navigate_page`、`wait_for` |
| 客户端与沙盒 | `launch_client`、`sandbox_start`、`sandbox_stop` |
| 快照与交互 | `take_snapshot`、`click`、`hover`、`fill`、`type_text`、`upload_file`、`press_key`、`drag` |
| 读取与调试 | `get_css_styles`、`evaluate_script`、`take_screenshot`、`list_console_messages`、`get_console_message`、`list_network_requests`、`get_network_request`、`list_dialogs`、`handle_dialog` |
| 外观、视口与 CPU 节流 | `emulate`、`resize_page` |
| 性能指标、Trace 与自定义轨 | `get_performance_metrics`、`performance_start_trace`、`performance_stop_trace`、`performance_analyze_insight`、`performance_analyze_custom_track` |
| 原生录屏与渲染时间线 | `screencast_start`、`screencast_stop`、`get_visibility_diagnostics`、`render_start_recording`、`render_stop_recording`、`get_render_frame` |
| 动画枚举与控制 | `list_animations`、`control_animations` |

共 41 个工具。元素目标支持三种写法（互斥）：`take_snapshot` 返回的 `uid`（推荐）、唯一命中的 CSS `selector`，或思源语义定位（`blockId` 对应 `data-node-id`，可组合 `dataType` / `dataSubtype`，如 `NodeHeading` + `h2`）。页面级工具的 `pageId` 可省略，缺省使用 `select_page` 选中的当前页面（`select_page` / `close_page` 仍需显式 `pageId`；这与上游默认强制 `pageId` 的路由是有意的便捷差异）。完整参数见 `skills/siyuan-devtools/references/tools.md`。

工具行为要点：

- **统一动作执行**：`click` / `hover` / `fill` / `type_text` / `upload_file` / `press_key` / `drag` / `evaluate_script` 执行后统一做短暂 DOM 稳定等待；`includeSnapshot` 时再做一次视觉落定并返回新快照。动作期间监听主导航、dialog、popup 与控制台错误；有事件时才附带 `navigation` / `openedPages` / `dialogs` / `consoleErrors`。底层操作通过 `AbortSignal` 支持取消。
- **输入与文件上传**：`fill` 直接设值（适合普通 input/select），`type_text` 通过 `keyboard.type` 逐键触发真实输入链路（不传目标输入到当前焦点，适合先 `click` 进 Protyle 再输入；传目标则先点击聚焦）；`upload_file` 直接给 `<input type="file">` 设文件（`mode:"input"`）或点击目标触发 `filechooser` 后选文件（`mode:"filechooser"`），上传文件与截图路径共用允许根目录限制。
- **原生 Dialog 处理（CDP 弹窗）**：`DialogCollector` 持久监听 `alert`/`confirm`/`prompt`/`beforeunload`，`list_dialogs` 分页查询（最多保留 100 条，id 单调递增）。动作（交互工具、`navigate_page`、`evaluate_script`）期间按 `dialogPolicy`（默认 dismiss）与 `promptText` 自动处理并记录。动作之外出现的弹窗**保持 `action:"pending", outcome:"pending"` 不静默取消**，由 `handle_dialog`（`action:"accept"|"dismiss"`，可选 `id` 省略时处理最近一个、`promptText`）显式处理。存在 pending 弹窗时，`list_pages` / `select_page` 返回缓存标题、当前地址和 `pendingDialogId`，`theme` 与 `density` 为 `null`。依赖渲染的工具（包括 `emulate`、`resize_page`）提前报 `DIALOG_OPEN`；`close_page` 解跟踪/关闭前自动 dismiss 遗留 pending 弹窗，避免原生模态框残留。已处理或未知 id 报 `DIALOG_NOT_FOUND`。（与上游全部弹窗默认手动处理不同：本项目动作期间默认 dismiss 以防无人值守自动化卡住，动作外模型与上游一致。）**适用范围注意（实机验证结论）**：这套机制只覆盖触发 CDP `dialog` 事件的弹窗（已在 `target:"browser"` 真实 Chrome 验证）。Electron 桌面壳的原生 `window.alert/confirm/prompt` 走主进程同步原生窗口（Win32 `#32770`），不触发 Playwright `dialog` 事件且弹窗期间会阻塞 Electron 主进程与 CDP 调试端口，无法由 MCP 接管或处理，弹窗会留在桌面等用户手动关闭；关闭后页面 JS 恢复。思源自身的 `.b3-dialog` 等 DOM 弹窗不受影响，正常用 `take_snapshot`/`click` 处理。
- **页面自动发现**：browser context 的 `page` 事件、Electron launch 的 `window` 事件以及动作中的 popup 会自动注册为 MCP 页面（返回 `openedPages`）；新页面不抢占当前选中页，只有此前没有任何页面时才自动选中。Electron attach 模式共享用户客户端，`close_page` 只解除 MCP 跟踪并阻止同一窗口被自动发现重新注册。
- **外观一致性与独立校验**：`emulate` 应用后同时交叉校验 DOM 属性与内存配置：`data-theme-mode` 对 `appearance.mode`（0/1）、`data-ui-density` 对 `appearance.compactMode`（`compactMode` 是思源真实的紧凑配置字段），不一致或主题样式表加载失败报 `PAGE_ACTION_FAILED` 并尽力回滚，`overrides` 只在成功后提交。`applyTheme` 在 `<link>` 加载成功后才写 `data-theme-mode`；`applyDensity` 同步内存配置、`data-ui-density` 和 `input#compactMode` 并派发 resize，但**只改内存态不发 HTTP patch，不把临时模拟写进工作区配置文件**。`list_pages` 的 `theme`/`density` 同样交叉校验（不一致返回 `null`）。移动端 `density=compact` 报 `INVALID_ARGUMENT`。已提交的 `theme`/`density` override 会在 `navigate` 以及外部整页刷新（如内核广播 `reloadui` 触发的 `location.reload`）后自动回放（同一主文档只回放一次；`uid` 仍按导航代次失效需重新快照）。`emulate` 还整组替换 `cpuThrottlingRate`（>=1，如 `4` 表示 4 倍 CPU 降速），传 `1` 或省略即恢复为不节流（`overrides.cpuThrottlingRate` 记为 `null`）；CPU 节流经本页生命周期 CDP 设置（未用过不多发），跨导航自动回放、会话释放时尽力恢复 1，失败同样尽力回滚。
- **结构化输出与省重复**：对象结果返回 `content`（紧凑 JSON 文本）+ `structuredContent`；`take_snapshot` 的 `content` 是快照文本，`structuredContent` 只放 `{pageId,mode,count,truncated}` 摘要、不重复整段快照字符串（`sdc take_snapshot --output-format json` 会自动从 `content` 补出 `text`）。错误统一为 `{code,message}` JSON 文本。
- **快照与 uid 语义**：`take_snapshot` 默认 `mode:"dom"` 在文本行输出 `blockId="..." dataType="..." dataSubtype="..."`，可直接喂给语义定位；候选只含 `[data-node-id]` 和块级 `[data-type^="Node"]`（避免裸 `[data-type]` 内联格式 span 噪声）及常规交互元素，并遍历 open shadow DOM（shadow 内元素也能用 uid 定位）。uid 严格代次：同一页面每次新快照使**该页**旧 uid 报 `STALE_UID`（其他页面快照不影响；比上游按后端节点复用 uid 更严格，属有意约定），导航/移除也失效。`mode:"accessibility"` 通过 CDP 读 AX 树并按 `backendDOMNodeId` 直接解析句柄，不再做全量 DOM 索引路径往返；`SnapshotStore` 只保留 Node 侧句柄，查询匹配规则与伪元素时在当前 CDP 会话解析节点。指定 `selector` 后，`maxElements` 只限制目标子树。
- **`wait_for`**：跨 frame 使用 Playwright 文本引擎做大小写敏感、空白归一化子串匹配；`visible:false`（默认）**包含隐藏文本**，`visible:true` 要求可见，跨内联标签文本可匹配。返回 `{ok,matched,text,visible}` 不自动附快照；真正超时 `WAIT_TIMEOUT`、页面关闭 `PAGE_CLOSED`、非导航类异常报 `PAGE_ACTION_FAILED`（不伪装成超时）。
- **重资产**：`take_screenshot` 未传 `filePath` 且图片超过约 2 MB 时自动保存到 `os.tmpdir()/siyuan-devtools-artifacts` 并返回 `{ok:true,pageId,filePath,mimeType,bytes,autoSaved:true}`（工具 description 已同步写明）；过期文件在首次保存及之后按节流间隔（`min(maxAgeMs, 5min)`）由后续保存触发 24 小时清理，长驻 daemon 也会持续清理。
- **CSS 来源与可见性**：`get_css_styles` 默认返回紧凑 computed/inline/box（元素 `visible` 与快照、伪元素一致检查 `opacity`）。`includeMatchedRules`/`includeInherited` 返回来源文件、行号与声明 `{property,value,important?,resolved?}`：规则按特异性/匹配顺序由高到低分页，默认过滤 UA 规则；`resolved` **只在该声明含 `var()` 且能解析时**给出代入当前自定义属性后的值，不再把元素最终 computed 值错贴给失败声明；因 CDP 原始规则顺序不含完整 `@layer !important` 优先级，**不输出近似的 `active` 标签**，最终生效计算值以顶层 `computed` 为准。继承链 `inheritedDepth` 从 1 起算最近祖先，传 `pseudo` 时额外给 `inheritedDepth:0, isHost:true` 的宿主规则。伪元素盒模型直接取 CDP 四边形，去掉手写 CSS 布局估算器。支持 shadow DOM 目标（uid 按句柄解析、selector 查不到时回退到句柄）。
- **控制台、网络与性能**：采用列表 + 详情模式。`list_console_messages` 返回带稳定 `id` 的摘要，`get_console_message` 读取完整文本、位置、参数摘要与堆栈（主 frame 导航清空消息但不重置 id）；`list_network_requests` 返回最近 300 条请求摘要并支持按资源类型/方法/失败/URL 过滤，每页响应体缓存上限 8 MiB，只预取长度已知、未压缩且不超过 512 KiB 的小文本，其余按需读取，跨导航后浏览器可能已释放响应体。`get_network_request` 返回请求与响应头、POST 数据与响应体；文本响应体超过约 8 KB 或二进制响应会保存到 `os.tmpdir()/siyuan-devtools-artifacts` 并返回摘要、预览与 `filePath`。`get_performance_metrics` 读取当前文档的 Navigation/Paint/LCP、资源体积与最慢请求、JS 堆及 CDP 累计任务/脚本/布局指标，不触发 trace 或重载。

<details>
<summary>动效、裁剪与性能观察（时间线 / 视觉帧 / MP4 / Trace / 动画）</summary>

- **交互顺序（无需手写脚本）**：先 `render_start_recording({ pageId, targets: [{ selector: ".b3-menu" }] })` 立即拿到 `recordingId`（录制不占跨调用队列锁），随后正常调用 `click`/`hover`/`evaluate_script`，再用 `get_render_frame({ recordingId, timeMs })` 查某时刻历史样本，或 `render_stop_recording({ recordingId })` 停止取摘要。即时状态用 `get_visibility_diagnostics`（不 settle、不滚动）。
- **CLI 对象数组**：`render_start_recording` 的 `targets` 支持多次传 JSON 对象或一个 JSON 数组，例如 `sdc render_start_recording --targets '{"selector":".b3-menu"}' '{"selector":".b3-dialog"}'` 或 `sdc render_start_recording --targets '[{"selector":".b3-menu"}]'`。每个目标是严格对象（uid / selector / 思源语义字段三选一），1–8 个；选择器允许开始时不存在（稍后创建自动匹配），不允许当前多义（`SELECTION_AMBIGUOUS`）；uid 始终跟随原节点。
- **时间单位与对齐**：render 的 `timeMs`/`tMs`/`startMs`/`peakMs` 是相对录制起点的毫秒（`epochMs ≈ timeOrigin + startPerfNow + timeMs`），`get_render_frame` 返回最近样本的实际 `actualTimeMs` 与偏差 `deltaMs` 以及当时的祖先/样式证据——**只读录制期历史数据，DOM 之后恢复或导航不会覆盖证据**。trace 的 `summary.bounds`、`min`/`max` 与条目 `ts` 是 Chrome 单调时钟绝对微秒（µs），同时附相对毫秒 `startMs`/`durationMs`。
- **时长、保留与上界**：render 录制 `maxDuration` 默认 15000 ms（上限 60000 ms），页面不刷新 rAF 也会到时冻结（`max_duration`），随后 `render_stop_recording` 取回。每页同时只允许一个 active 录制，并保留最近 2 份已结束录制（被挤出的 ID 报 `RECORDING_EXPIRED`）。帧数/样本数/事件数/视觉帧数与字节数均有上限，超限标 `truncated`；完整逐帧曲线和全量 `summary.events` 在 stop 返回的 `samplesFilePath`（异步 gzip 的 `.json.gz`）里，MCP 只给紧凑预览（`events` 最多 50 条且优先保留裁剪区间、`screenshots.frames` 最多 3 张预览图，完整图像路径看 `screenshots.indexFilePath`）；maxDuration 或导航一到就会立刻停止视觉帧接收并发出 `stopScreencast`。裁剪摘要按目标与祖先 `nodeId` 连续分段、同一祖先改 class 不分裂、视口越界单列 `viewport_clipping`（`clippedEdges` 不超目标自身宽/高）；短暂遮挡需在 `render_start_recording` 的 `include` 显式加 `"occlusion"`，`render_stop_recording` 的 `events` 会直接给出 `type:"occlusion"` 区间（`peakMs`/`maxOccludedRatio`/`occluders`），无需翻 `.json.gz` 逐帧找，用 `get_render_frame` 传 `peakMs` 即可在 `targets[0].sample.occlusion` 核对当时遮挡证据。Chrome Tracing 是浏览器级共享资源（可能包含同 Chrome 其它标签页），本进程同浏览器只允许一个 owner，冲突报 `TRACE_CONFLICT`；另有 120s 安全时长上限（与 `autoStop` 5s 不同），到时自动后台停止并释放 owner，之后 `performance_stop_trace` 正常取回；`stop` 传非法路径会先报错且不丢录制，`performance_analyze_insight` 与 `performance_analyze_custom_track` 只针对本页最近一次 trace。
- **视觉帧需 opt-in**：普通 render 录制只做页面内样本采集，**不开启屏幕采集**。只有 `include` 显式加 `"screenshots"` 才通过独立 `Page.startScreencast` 存 JPEG 视觉帧（`Page.screencastFrame` 及时 ack），`get_render_frame` 返回最近的 `screenshot.filePath` 与时间偏差（与几何样本不保证一一对应）；默认 `take_screenshot` 的 settle/等待语义完全不变。它与原生 MP4 录屏互相独立。
- **原生 MP4 录屏**：`screencast_start({ filePath: "a.mp4", fps: 15 })` → 交互 → `screencast_stop()`，用 CDP `Page.startScreenRecording` 输出真实 MP4（`audio:false` 无声音，不依赖 ffmpeg）。`browserWindow` 只有显式传 `true` 才录整个浏览器窗口，且 `--sandbox-only` 下禁用（报 `SANDBOX_ONLY`）。不支持的旧 Chrome/Electron 报 `SCREENCAST_UNSUPPORTED`，请改用 render 的 `screenshots` 视觉帧序列，不会伪造 mp4。trace 的 `filePath` 支持 `.json` / `.json.gz`（`.json.gz` 真压缩），省略时自动写受管临时 `.json.gz`。
- **Trace 分析与自定义轨**：自定义轨用 `performance.measure(name, { detail: { devtools: { dataType: "track-entry", track: "flow", trackGroup: "g1" } } })` 产生（Main/Frames 不算 custom track）。`performance_analyze_custom_track` 支持 `min`/`max`（绝对 µs）、`trackGroup` 消歧、`pageIdx`（0 起）/`pageSize`（默认 50、最大 500），并给出按名称 inclusive duration 汇总。`performance_analyze_insight` 要求 `insightSetId`/`insightName` 在上次 `summary.insightSets` 里真实存在。分析只针对受管副本读取（外部同名导出路径被别的页覆盖也不影响结果；页面释放或下次 trace 时清理缓存副本），长任务与渲染耗时限定在目标 `CrRendererMain` 主线程（附 `rendererThreadScope` 的 pid/tid，缺线程元数据时明确标未过滤）；解析在独立 worker 中用 Trace Engine 离线进行，即使解析失败（`parseError` / `TRACE_PARSE_FAILED`）原始 trace 文件也保留。
- **动画控制**：`list_animations` 不传目标枚举全文档，传目标枚举元素（可加 `subtree`）。`control_animations` 必须传目标或显式 `all:true`，支持 `pause`/`resume`/`seek`（配 `timeMs`，定位后保持暂停便于截图）/`setPlaybackRate`（配 `playbackRate` 慢放或恢复 1）。**只覆盖 Web Animations API**，不管任意 JS `requestAnimationFrame` 自绘动画；调试后记得恢复 `resume` + `playbackRate: 1`，避免桌面停留在暂停/慢放状态。
- **路径、隐私与非因果提示**：显式 `filePath` 只能写到 server cwd、系统临时目录或 `--filesystem-root`（写前二次校验），省略时写 ArtifactStore 受管临时目录（24h 过期清理）。交互标记只记 `pointerdown`/`click`/`hover`/`keydown` 等类型与时间（**不记按键值**），不录音，不上传 CrUX 或向外部服务发送页面数据。裁剪量、`occlusion`（`elementsFromPoint` 抽样启发式）、`clip-path`/mask/圆角疑点、长帧间隔与速度/跃变候选都是**线索与证据而非因果结论**：可疑裁剪不等于 bug，长间隔也可能来自后台节流或采样开销。

</details>

## 沙盒与多 Agent 并发

每个并行任务使用独立的工作空间、内核端口和构建目录。`isolatedContext` 可以隔离 Chrome 的 Cookie 和存储，同一个思源内核发出的 `reloadUI` 仍会刷新连到它的所有页面。

### 从启动到回收

1. 在自己的 worktree 里调用 `sandbox_start({worktree})`。默认从上次使用的工作空间派生，也可用 `sourceWorkspace` 指定一个专用测试工作空间。按 `public/theme.json` 或 `public/plugin.json` 推断类型和包名。两种清单同时存在时指定 `kind`，没有清单时同时给出 `kind` 和 `packageName`。显式参数与清单冲突会在启动前报错。
2. 在该 worktree 的独立 shell 中用返回的 `env` 运行 `pnpm vite build --watch`，或在 Bash 中执行 `watchCommand`。确认 `SIYUAN_PORT`、`SIYUAN_THEME_DIR`、`SIYUAN_PLUGIN_DIR` 属于本次沙盒。使用自定义 `publicDir` 时核对真实清单名与 `installDir`。等待首轮输出“会话就绪”。只测试已有前端时可跳过构建。
3. 用 `new_page({target:"browser", url:frontendUrl})` 打开页面。测移动端时将 URL 中的 `desktop` 换成 `mobile` 并传 `frontend:"mobile"`。后续调用显式传 `pageId`，每次刷新后重新获取 `uid`。
4. **先停自己的 watch，再调用 `sandbox_stop({sandboxId})`**。端口可能被复用，遗漏的 watch 可能向后来启动的内核发送刷新请求。服务不管理 watch 进程。

### 哪些数据进入沙盒

| 数据 | 默认行为 |
|---|---|
| `conf/conf.json` | 保留外观和编辑器等设置，禁用同步、清空访问授权码，移除 `user`、`repo`、`api`、`uiLayout`。插件设置和其他配置可能含敏感数据 |
| `conf/appearance` | 复制字体、图标、语言包等子目录。指向外部 `conf` 的链接可能导致思源拒绝加载语言包 |
| 主题、插件、表情、`data/storage/petal` | 复制实目录和文件，跳过内部链接与特殊文件。开发包目录预先创建为空的私有实目录 |
| 笔记本 | 默认复制最小的一个配置可读、未加密的笔记本。`notebookIds:[]` 不复制笔记，显式 ID 也必须是有效、未加密的笔记本实目录 |
| 附件和额外资源 | `data/assets` 默认是空目录。**`linkAssets:true` 与 `linkDirs` 创建可写共享链接，修改会写回源工作空间**。`linkDirs` 仅接受额外的 `data` 实目录名，禁止笔记本、`assets`、`storage`、`plugins`、`themes`、`emojis`。共享目标必须是存在的实目录，建链失败会报错 |
| 最小模式 | `minimal:true` 只派生语言、外观配置和外观资源，跳过背景包、插件设置和笔记，不能指定非空 `notebookIds` 或共享目录 |

单次复制文件总量上限为 512 MiB。需要更少数据时选 `minimal:true` 或指定更小的测试工作空间。沙盒用于可信开发，内核和插件仍有宿主进程权限。只向可信调用方提供工具。

### 连接、路由与停止

- 通过 `--kernel-path` 或 `SIYUAN_DEVTOOLS_KERNEL_PATH` 在服务启动时指定内核程序。默认从思源安装目录定位。旧的 `sandbox_start.kernelPath` 已移除。内核使用独立的 `--workspace`、`--home-dir` 和随机端口。`timeout` 是就绪等待时间，默认 60000 ms。仅在 `getWorkspaceInfo` 返回预期工作空间后发布结果，`logs.kernel` 指向内核日志。
- 显式 `url` 优先。启动沙盒后默认使用 Chrome，只有一个运行中的沙盒且未连接桌面端时可省略 URL。多个候选报 `AMBIGUOUS_KERNEL`。全部沙盒停止或意外退出后，隐式地址报 `SANDBOX_NOT_RUNNING`，不会自动落到 6806。可重新启动沙盒或显式连接桌面端。
- 建议每个 worker 使用单独的 stdio 进程并在启动时加 `--sandbox-only`。此时禁止 `launch_client`、Electron 目标和可写共享目录。`new_page` 只接受本会话活动沙盒，`navigate_page` 会核对原沙盒的 ID 和地址，拒绝刷新已失效的页面。跨沙盒弹出页会被关闭。这些检查用于防误操作，无法拦截网络请求或隔离脚本和系统权限。
- `sandbox_stop` 按登记的沙盒 ID 关页，包括已跳转到别处的页面。仅在子进程仍存活且复核工作空间成功时发送 JSON 退出请求。超时后尝试终止本次创建的进程树，确认退出才删目录。`cleanupPending:true` 时保留记录、`path` 和 `warning`，用相同 ID 重试。`stopped:false` 且仍待清理时切勿手动删目录。已清理的 ID 再停返回 `alreadyStopped:true`。
- 断开 stdio 或 `sdc stop` 也会尝试回收。启动时指定 `--log-file` 可保留失败诊断。合并后由主进程通过 `launch_client` 串行验收桌面端。详见[沙盒设计](docs/multi-agent-sandbox-design.md)。

## CLI 参数

启动参数参考 `chrome-devtools-mcp`，使用 `yargs` 解析；`--help` 可查看完整列表。优先级为 **CLI > `--config` JSON 配置文件 > 环境变量 > 默认值**：

| 参数 | 说明 |
|---|---|
| `--target electron\|browser` | `new_page` 的默认目标（默认 `electron`） |
| `--headless` / `--no-headless` | Chrome 是否无头；默认有头（`--no-headless` 可覆盖 `SIYUAN_DEVTOOLS_HEADED=0`） |
| `--port <port>` | 思源内核端口（默认 `6806`） |
| `--url <url>` | browser 页面默认前端 URL；不可达时不自动拉起桌面端 |
| `--viewport <宽x高>` | browser 新页面默认视口，如 `390x844` |
| `--workspace <dir>` | `launch_client` 和 Electron `new_page` 连接桌面端时核实的工作空间 |
| `--sandbox-only` | 限制桌面连接、共享写入和页面工具的目标地址 |
| `--kernel-path <file>` | 沙盒内核可执行文件路径 |
| `--electron-path <file>` | SiYuan 桌面客户端可执行文件路径 |
| `--electron-port <port>` / `--electron-cdp-url <url>` | 连接已有桌面端的调试端口 / CDP 地址（CLI URL 优先于端口） |
| `--browser-channel <name>` | Playwright Chromium channel（默认 `chrome`） |
| `--allow-insecure` | 允许非 loopback 的明文 HTTP URL |
| `--allow-unrestricted-paths` | 允许 `take_screenshot` 写入和 `upload_file` 读取任意路径（默认只允许 cwd、系统临时目录与 `--filesystem-root`） |
| `--filesystem-root <dir>` | 追加允许 `take_screenshot` 写入和 `upload_file` 读取的根目录 |
| `--log-file <file>` | 将诊断日志追加写入文件（stdout 仍只保留 JSON-RPC） |
| `--config <file>` | JSON 配置文件路径；文件字段使用同名 camelCase 键（如 `logFile`） |

配置文件示例：

```json
{
  "target": "browser",
  "headless": true,
  "port": 6806,
  "viewport": "390x844",
  "logFile": "./siyuan-devtools.log"
}
```

未知命令行参数会向 stderr 输出警告但不会阻止启动；非法 JSON 配置、错误字段类型或未知配置键会直接报错退出。启动与退出生命周期监听 stdin `end`/`close`、`SIGINT`/`SIGTERM`/`SIGHUP`，清理卡住时 5 秒后强制退出。

## 环境变量

环境变量仍可作为默认值使用，CLI 参数与配置文件优先：

| 变量 | 默认 | 说明 |
|---|---|---|
| `SIYUAN_DEVTOOLS_TARGET` | `electron` | 默认目标；`--target` 优先 |
| `SIYUAN_DEVTOOLS_KERNEL_PATH` | 自动查找 | 沙盒内核路径（`--kernel-path` 优先） |
| `SIYUAN_DEVTOOLS_SANDBOX_ONLY` | 未设置 | 设为 `1` 启用 `--sandbox-only` |
| `SIYUAN_DEVTOOLS_ELECTRON_PATH` | 自动查找 | 思源桌面端可执行文件路径（`--electron-path` 优先） |
| `SIYUAN_DEVTOOLS_ELECTRON_CDP_URL` | 未设置 | 显式指定桌面端 CDP 地址；显式配置失败会直接报错 |
| `SIYUAN_DEVTOOLS_ELECTRON_PORT` | 未设置（读取 `DevToolsActivePort`） | 显式指定桌面端 CDP 端口；未设置时按默认流程读取 `DevToolsActivePort` |
| `SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE` | 思源默认/上次工作空间 | 桌面端启动或连接时核实的工作空间，工具参数 `workspace` 优先于 `--workspace` 和环境变量 |
| `SIYUAN_PORT` | `6806` | browser 模式下默认思源端口；不可达时报 `SIYUAN_SERVER_UNAVAILABLE`（不自动拉起桌面端，`--port` 优先） |
| `SIYUAN_DEVTOOLS_HEADED` | 有头（显示窗口） | 设为 `0` / `false` / `no` / `off` 时浏览器改用 headless；`--headless` / `--no-headless` 优先 |
| `SIYUAN_DEVTOOLS_BROWSER_CHANNEL` | `chrome` | Playwright 浏览器 channel（`--browser-channel` 优先） |
| `SIYUAN_DEVTOOLS_ALLOW_INSECURE` | 未设置 | 设为 `1` 允许非 loopback 的明文 HTTP URL（`--allow-insecure` 优先） |
| `SIYUAN_DEVTOOLS_ALLOW_UNRESTRICTED_PATHS` | 未设置 | 设为 `1` 允许 `take_screenshot` 写入和 `upload_file` 读取任意路径 |
| `SIYUAN_DEVTOOLS_FILESYSTEM_ROOT` | 未设置 | 追加允许 `take_screenshot` 写入和 `upload_file` 读取的根目录 |
| `SIYUAN_DEVTOOLS_LOG_FILE` | 未设置 | 诊断日志文件（`--log-file` 优先） |
| `SIYUAN_DEVTOOLS_CONFIG` | 未设置 | JSON 配置文件路径（`--config` 优先） |
| `SIYUAN_DEVTOOLS_SESSION_ID` | 未设置 | daemon CLI 的默认会话 ID（`--session-id` 优先） |

electron 两种模式的生命周期（只有 `launch_client` 会触发 launch，`new_page` 仅 attach/复用已有连接）：

- **launch**（由 `launch_client` 触发）：没有已有可连接客户端且无运行中进程时由 MCP 启动；固定传 `--remote-debugging-port=0`，启动后从 `DevToolsActivePort` 读取并校验实际调试端口。默认从 `~/.config/siyuan/workspace.json` 取最后一个仍存在的默认工作空间并传 `--workspace`（传了随机空闲 `--port` 给内核，真实端口以返回的 `kernelUrl` 为准），不自动创建临时工作空间；显式 `workspace` 或环境变量优先。关闭 MCP 或执行 `sdc stop` 时关闭本次 launch 的桌面端，不删除工作空间。
- **attach**：`launch_client` 或 `new_page`（electron）读取 `DevToolsActivePort` 并校验端点存活后连接；显式 `--electron-cdp-url` / `--electron-port` 优先。若传了 `workspace` 会调用 `/api/system/getWorkspaceInfo` 校验一致，不一致报 `WORKSPACE_MISMATCH`。`close_page` 只解除跟踪、不关闭窗口；attach 的用户客户端在 MCP 断开时不被关闭。

browser 模式默认以有头 Chrome 打开已在运行的思源前端（不会自动拉起桌面端）：页面通过常驻 CDP 会话做视口/设备模拟与截图，`take_screenshot` 不会重置移动端模拟，并开启 CDP focus emulation，使页面在后台或失焦时仍按聚焦状态运行 rAF/动画。页面由 MCP server 进程持有，MCP 断开时关闭（沙盒 `sandbox_stop` 只关闭属于该沙盒的页面并停沙盒内核）。

## Daemon CLI（sdc）

架构与 Chrome DevTools MCP 对齐：后台 daemon 进程托管 `McpServer`（与 stdio 入口使用同一套工具与 `ToolHandler`），通过本地 socket（Windows 为 named pipe）接收请求；`sdc` / `siyuan-devtools-cli` 是 daemon 客户端，stdio MCP 入口则保持独立的直接启动路径。

```bash
sdc start --target browser --viewport 390x844 --log-file ./syd.log  # 启动或重启 daemon
sdc status                                                          # 查看 pid、socket、启动参数与版本
sdc list_pages                                                      # 直接调用工具；daemon 未运行时会自动启动
sdc new_page --target browser --frontend mobile
sdc click --pageId 1 --selector '.protyle-wysiwyg'
sdc fill --pageId 1 --selector 'input' --value '- hello'
sdc take_screenshot --pageId 1 --filePath ./shot.png
sdc drag --pageId 1 --from '{"uid":"1_1"}' --to '{"selector":".target"}'
sdc stop                                                            # 停止 daemon 并释放浏览器/桌面端
```

- **会话隔离**：`--session-id <id>`（或环境变量 `SIYUAN_DEVTOOLS_SESSION_ID`）为每个会话启动独立 daemon、页面注册表与任务队列；ID 只能含十六进制字符和连字符（如 UUID）。不传时共享默认 daemon。注意 Electron attach 模式下不同 daemon 仍可能连接到同一个真实思源客户端和工作空间，实际窗口/数据是共享的。
- **工具命令**：命令名与 MCP 工具名一致（`list_pages`、`new_page`、`take_snapshot`、`click` 等），参数由工具 zod schema（经公开 `z.toJSONSchema` 接口）自动生成 flag，如 `--pageId`、`--fullPage`、`--includeSnapshot`（kebab-case 写法如 `--page-id` 同样可用）。数组参数用 `--text a b`；对象参数（`drag` 的 `from`/`to`）接收 JSON 对象字符串；以 `-` 开头的文本值会被保护为普通值，也可写成 `--value=--text`。
- **输出控制**：所有工具命令支持 `--output-format md|json`（默认 `md`）与 `--rpc-timeout 90s|5m|1h`（默认 `180s`）。`json` 模式输出真实结构化对象（文本类结果如 `take_snapshot` 从 `content` 补出 `text` 字段）；错误输出 `{code,message}`（无法解析时包装为 `{message}`）；截图等 image content 在 CLI 中写入临时文件并输出路径；工具失败时退出码为 1。
- **daemon 状态检查与按工具 schema 校验**：工具调用前只查询一次 `status`，返回每个工具独立的 `toolSchemaHashes`（基于输入 JSON Schema，忽略 `description` 和 `title` 等纯说明字段）。只有**本次调用那个工具**的 schema 与 CLI 不一致时才阻断并提示 `sdc start` 重启，改其它工具不会误伤当前命令；版本不一致仅给警告。`status` 输出 pid/socket/start-date/version 与启动参数。
- **启动锁与 stop 鉴权**：daemon 用**原子 `mkdir daemon.lock/` 目录 + `owner.json`** 抢锁（记录 pid、随机 token、进程启动时间 `processStartedAt`）。回收死锁与 `release` 都先把目录原子 `rename` 到唯一隔离路径、核对 token/raw 快照后再删（或恢复），避免 ABA 误删新锁；通过进程启动时间识别“原 daemon 已死、PID 被无关进程复用”的旧锁，不会把复用 PID 的无关活进程当成原 daemon。socket `stop` **强制校验 owner token**（缺省 token 也拒绝，报 `Daemon owner mismatch`）；`sdc stop` 自动读取 PID 文件里的 token，历史纯数字 PID 文件回退 `SIGTERM`。
- **生命周期**：`sdc start` 先用同一配置解析器校验参数/配置文件，再停止同会话旧 daemon 并启动新进程；直接调用工具时若 daemon 未运行，会以默认配置/环境变量自动启动。`sdc stop` 通过带 token 的 socket 请求停止，超时后回退终止进程并清理 PID/socket；daemon 进程退出时会关闭 McpServer 持有的页面与浏览器/桌面端。
- 运行时文件位于用户运行时目录（Linux/macOS 为 `$XDG_RUNTIME_DIR` 或 `/tmp` 下的 `siyuan-devtools-mcp-<uid>`，Windows 为 `%TEMP%\siyuan-devtools-mcp`；指定 session 时目录追加 `-<session>`，Windows named pipe 还包含用户名）；stdout 仅用于 CLI 输出，daemon 诊断日志写入 `start --log-file` 指定的文件。

## Skill 安装

```bash
siyuan-devtools-cli install --skills            # 安装到当前项目 .agents/skills/siyuan-devtools
siyuan-devtools-cli install --skills --global   # 安装到 ~/.agents/skills/siyuan-devtools
siyuan-devtools-cli install --skills --check    # 校验版本与文件摘要
sdc install --skills                            # 等价短命令
```

安装会复制整个 `skills/siyuan-devtools/`（入口 `SKILL.md` + `references/`），并写 `.installed.json`（版本、文件列表、sha256）。

## 开发

```bash
pnpm install
pnpm run check                            # type-check + vitest（源码/协议/契约快照测试）
pnpm run test:update-snapshots            # 显式更新 tests/__snapshots__ 契约快照（变更需逐行审查 diff）
pnpm run test:smoke                       # 先 build，再跑构建产物冒烟（MCP 握手 + CLI + fake 内核子进程沙盒生命周期/自动回收）
pnpm run test:e2e                         # 无需思源客户端：本地夹具 + 真实 Chrome 回归 38 个适用的页面工具
pnpm run test:memory                      # 先 build，再跑 daemon 内存基准（RSS 增长超过 10% 失败）
node scripts/electron-smoke.mjs           # 桌面端冒烟（含 new_page 不自动拉起断言与 launch_client launch；需先关闭已有客户端）
node scripts/electron-attach-smoke.mjs    # 桌面端 attach 冒烟（自带临时客户端）
node scripts/mcp-smoke.mjs                # 完整回归（真实思源页面 + 真实沙盒内核场景 + 夹具页全部 41 个工具覆盖（不含 3 个思源专属工具的 fixture 运行覆盖 38 个））
node scripts/mcp-smoke.mjs --scenario sandbox  # 构建后用临时夹具验证两个真实思源内核和 Chrome
node scripts/mcp-smoke.mjs --list         # 列出冒烟场景
node scripts/mcp-smoke.mjs --fixture-only --scenario fixture-core   # 只跑单个场景
```

结构：

```
src/bin/                     入口：siyuan-devtools-mcp（包名 bin siyuan-devtools 指向它）与 siyuan-devtools-cli（sdc 别名）
src/cli.ts                   siyuan-devtools-cli / sdc 实现：daemon 命令、工具命令与 install --skills
src/daemon/                  daemon 进程、本地 socket/named pipe 客户端、运行时路径与参数序列化
src/index.ts                 createSiyuanMcpServer（内部/测试构造）与 stdio 启动、日志与退出清理（package 无 main/exports，非 npm 库导入入口）
src/McpServer.ts             MCP Server 包装：SDK server、懒加载 McpContext、工具处理器注册与 close
src/BrowserManager.ts        Chrome 启动、Electron 附加/拉起、隔离上下文与连接关闭（Electron 状态统一存 electronStates Map）
src/McpContext.ts            页面生命周期、自动发现、选中页维护与任务队列入口（createPageEntry 统一构造 McpPage）
src/McpPage.ts               单页状态与操作入口：动作执行、外观、快照、样式、输入/上传、console/network/dialog、性能与 target driver
src/page/                    页面领域模块：PageRegistry / ElementResolver / SnapshotBuilder / AccessibilitySnapshotBuilder /
                             CssInspector / PerformanceInspector / PageActionRunner / AppearanceController；cdpNode.ts 提供 CDP 桥接（临时 global 返回前清理）
src/drivers/PageDriver.ts    页面渲染级 target 差异：视口/设备模拟、截图、focus emulation 与 bringToFront（窗口生命周期差异在 McpContext/BrowserManager）
src/SnapshotStore.ts         Node 侧快照引用表：uid（快照代次_序号）→ 元素句柄，不把持久引用放页面 window
src/collectors/PageCollector.ts  页面事件收集器（PageCollector / ConsoleCollector）；NetworkCollector；DialogCollector（manual pending + 动作内策略）
src/McpResponse.ts           MCP 返回结果：content + structuredContent、统一 {code,message} 错误
src/ToolHandler.ts           单工具处理器：参数校验复用、显式并发策略与页面注入、blockedByDialog 预检、取消信号与结果归一化
src/page-scripts/            就绪/稳定等待、外观、DOM 快照、样式与性能读取的页面内函数（统一从 index.ts 导入）
src/ArtifactStore.ts         大型结果受管临时文件存储（截图自动落盘与过期清理）
src/types.ts                 工具参数类型从 zod schema 推导；页面信息与结果类型
src/tools/                   工具定义：按领域拆分为 pages / client / sandbox / snapshot / input / css / script /
                             screenshot / emulation / console / network / dialogs / performance /
                             screencast / rendering / animations，tools.ts 聚合注册
src/sandbox/                 包清单解析、工作空间派生、独立内核启动与回收
src/kernel.ts                桌面与沙盒共用的工作空间核验、内核 HTTP 协议
src/config/                  桌面端发现（electron）、目标与前端、设备、视口、URL、浏览器显示配置；
                             mcp-options / ConfigParser / ServerConfig 负责 CLI、配置文件与环境变量解析；
                             tool-cli 从工具 zod schema 经 z.toJSONSchema 动态生成 daemon CLI 参数
src/utils/                   错误类型、TaskRunner 队列树（per-page queue / dispose / pause）、路径策略、诊断日志与通用工具
src/skills/install.ts        skill 安装/校验
src/version.ts               包根目录与版本号
tests/smoke/                 构建产物 Vitest 冒烟（pnpm run test:smoke）
tests/__snapshots__/         契约快照（MCP 工具清单/调用结果、响应壳层、伪元素几何、wait_for 输出）
scripts/mcp-smoke.mjs        场景化端到端冒烟入口（--list / --scenario / --fixture-only）
scripts/smoke_scenarios/     冒烟场景与本地夹具 HTTP 服务
scripts/profile/             daemon 内存基准（daemon-memory.mjs）
```
