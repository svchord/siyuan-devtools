# 工具参考

页面级工具的 `pageId` 可省略：省略时使用 `select_page` 选中的当前页面，显式传入则按 `pageId` 路由；`select_page` / `close_page` 仍必须显式传 `pageId`（与上游 Chrome DevTools MCP 默认强制 `pageId` 的路由不同，这是本项目的便捷约定）。元素目标支持三种写法（互斥）：

- `uid`：`take_snapshot` 返回的 uid（推荐）。
- `selector`：CSS 选择器，必须唯一命中一个元素。
- 思源语义定位：`blockId`（匹配 `data-node-id`）、`dataType`（匹配 `data-type`，如 `NodeParagraph` / `NodeHeading` / `NodeListItem`）、`dataSubtype`（匹配 `data-subtype`，如 `h2`）；可组合为 `[data-node-id=...][data-type=...]`，命中必须唯一。

> 平台差异（实机验证）：下述 `dialogPolicy` / `list_dialogs` / `handle_dialog` 只对触发 CDP `dialog` 事件的弹窗生效（`target:"browser"`）。Electron 桌面壳原生 `window.alert/confirm/prompt` 走主进程同步原生窗口（`#32770`），不发 CDP dialog 事件且弹窗期间阻塞 Electron 主进程与调试端口，MCP 无法接管，弹窗留在桌面等用户关闭（关闭后页面 JS 恢复）；思源 `.b3-dialog` DOM 弹窗正常用快照/点击处理。

所有对象结果同时通过 MCP `structuredContent` 返回（`content` 保留相同 JSON 文本）；`take_snapshot` 的 `content` 是快照文本，`structuredContent` 为摘要元数据 `{pageId,mode,count,truncated}`（不重复放整段快照字符串；`sdc take_snapshot --output-format json` 会从 `content` 补出 `text` 字段）。失败统一为 `isError:true` + `{code,message}` JSON 文本。

## 页面与会话

| 工具 | 参数 | 说明 |
|---|---|---|
| `list_pages` | 无 | 返回 `{pages:[{pageId,url,title,selected,target,electronMode,frontend,viewport,device,theme,density,overrides,isolatedContext,pendingDialogId?}]}`；`theme`/`density` 由 DOM 属性与内存 `appearance.mode` / `appearance.compactMode` 交叉校验（不一致为 `null`），`overrides` 是显式请求的 override 集合；不启动浏览器或桌面端 |
| `new_page` | `target?` (electron / browser), `url?`, `frontend?` (app / desktop / mobile), `viewport?`, `device?`, `theme?`, `density?`, `isolatedContext?`, `workspace?`, `timeout?` | **不自动拉起桌面端或内核**。默认 `target:"electron"` + `frontend:"app"`：仅 attach 已运行桌面端并采纳主窗口（`/stage/build/app/`；未运行报 `CLIENT_NOT_RUNNING`，启动请用 `launch_client`）。`target:"browser"` 用 Chrome（默认有头）打开思源前端：显式 `url` 优先，普通会话其次使用 `--url`、已连接的桌面内核或配置端口（默认 6806）。启动沙盒后默认用 Chrome，单一沙盒可省略 URL，多内核要指定 URL。沙盒全停后不回退到默认端口。不可达报 `SIYUAN_SERVER_UNAVAILABLE`（不自动拉起）。electron 拒绝 `url`/`device`/`isolatedContext`；browser 拒绝 `workspace`；`frontend:"desktop"`/`"mobile"` 未指定 target 时自动走 browser；mobile + `density:"compact"` 报 `INVALID_ARGUMENT`；popup 新页面自动注册（不抢占选中页） |
| `select_page` | `pageId`（必填）, `bringToFront?` | 设为当前选中页（只改 MCP 选中状态，标 `readOnlyHint:true`）；`bringToFront:true` 时带到前台，存在待处理弹窗时跳过激活 |
| `close_page` | `pageId`（必填） | browser 关闭页面（最后一个不能关）；electron 只解除 MCP 跟踪、不关闭桌面窗口，且同一窗口之后不会被自动发现重新注册。解除/关闭前会自动 dismiss 遗留 pending 弹窗，避免原生模态框卡住 |
| `navigate_page` | `pageId`, `type?` (url / back / forward / reload), `url?`, `timeout?`, `dialogPolicy?`, `promptText?` | 导航后回放该页显式请求过的 `theme` / `density` override（外部整页刷新如内核 `reloadui` 后也会自动回放）；等待思源前端就绪；可附带 `dialogs` / `consoleErrors` 等动作反馈。存在动作外遗留的 pending 弹窗时报 `DIALOG_OPEN`（先 `handle_dialog`） |
| `wait_for` | `pageId`, `text` 数组, `visible?`, `timeout?` | 跨 frame 用 Playwright 文本引擎按大小写敏感、空白归一化的子串匹配任一文本：`visible:false`（默认）**包含隐藏文本**，`visible:true` 要求可见元素；跨内联标签文本可匹配。返回 `{ok,matched,text,visible}`（不自动附快照）；超时 `WAIT_TIMEOUT`，页面关闭 `PAGE_CLOSED`，非导航类异常报 `PAGE_ACTION_FAILED` 而不伪装成超时 |

## 桌面客户端与沙盒

| 工具 | 参数 | 说明 |
|---|---|---|
| `launch_client` | `workspace?`, `timeout?` | 显式启动或连接真实桌面客户端（`SiYuan.exe`）：幂等，先 attach（`DevToolsActivePort` 或显式 CDP 端点），未运行且无占用进程时才 launch（`--remote-debugging-port=0`）。通过主窗口同源请求读取工作空间，传 `workspace` 时校验一致（不符报 `WORKSPACE_MISMATCH`，无法核实报 `WORKSPACE_UNVERIFIED`）。采纳主窗口并设为选中页，返回 `{mode:"launch"\|"attach", page:PageInfo, workspaceDir, kernelUrl, kernelPort}`；缓存 `kernelUrl` 供后续 browser `new_page` 缺省使用。仅自动发现的本机 HTTPS 自定义端口遇到 `ERR_CERT_AUTHORITY_INVALID` 时，在剩余时间内重试一次同端口 HTTP 预览，保持 Electron 原地址。MCP 退出时 attach 的客户端不关闭，本次 launch 的客户端关闭 |
| `sandbox_start` | `worktree?`, `sourceWorkspace?`, `kind?` (theme / plugin), `packageName?`, `notebookIds?`, `linkAssets?`, `linkDirs?`, `minimal?`, `timeout?` | 派生独立工作空间，启动 `SiYuan-Kernel serve` 并校验工作空间归属。默认复制外观资源、清理后的配置、插件设置、背景包和最小非加密笔记本，`notebookIds:[]` 不复制笔记。开发目录与附件目录初始为空。复制上限 512 MiB。`linkAssets:true` 和 `linkDirs` 共享可写源目录，写入会修改源文件。`linkDirs` 禁止笔记本和保留目录。`minimal:true` 只保留语言和外观，不能指定笔记本或链接。返回 `{sandboxId,port,workspaceDir,homeDir,kernelUrl,frontendUrl,kind,packageName,installDir,env,watchCommand,logs}`。调用方自行启动 watch 和页面 |
| `sandbox_stop` | `sandboxId`（必填） | 先自行停止 watch。按登记 ID 关闭页面，复核工作空间后请求内核退出，确认进程结束后删除目录。`cleanupPending:true` 时查看 `warning` 与 `path` 并用原 ID 重试。`stopped:false` 且待清理表示进程退出未确认。已清理返回 `alreadyStopped:true` |

## 快照与交互

| 工具 | 参数 | 说明 |
|---|---|---|
| `take_snapshot` | `pageId`, `mode?` (dom / accessibility), `selector?`, `verbose?`, `maxElements?` | 默认 `mode:"dom"` 输出思源属性令牌 `blockId="..." dataType="..." dataSubtype="..."` 供语义定位直接使用；候选包含 `[data-node-id]` 与块级 `[data-type^="Node"]`（不混进裸 `[data-type]` 内联格式 span）以及常规交互元素，遍历 open shadow DOM（shadow 内元素可用 uid 交互）。`mode:"accessibility"` 读 CDP AX 树并直接按 `backendDOMNodeId` 解析句柄，`maxElements` 在目标子树内计数，UID 可用于样式与伪元素规则查询。同一页面每次新快照使**该页**旧 uid 报 `STALE_UID`（其他页面不受影响；比上游后端节点复用 uid 更严格，属有意约定），导航/移除也失效；`selector` 只抓子树。`content` 是文本，`structuredContent` 是 `{pageId,mode,count,truncated}` |
| `click` | `pageId`, 目标字段, `dblClick?`, `button?`, `timeout?`, `includeSnapshot?`, `dialogPolicy?`, `promptText?` | 点击元素；动作后等待 DOM 落定；动作期间弹窗按 `dialogPolicy`（默认 dismiss）处理；有遗留 pending 弹窗时报 `DIALOG_OPEN` |
| `hover` | `pageId`, 目标字段, `timeout?`, `includeSnapshot?`, `dialogPolicy?`, `promptText?` | 悬停到元素 |
| `fill` | `pageId`, 目标字段, `value`, `timeout?`, `includeSnapshot?`, `dialogPolicy?`, `promptText?` | 直接填 input/textarea/contenteditable 值（`select` 选 value；`value:""` 清空）；不等同逐键输入，需要 Protyle 真实输入链路用 `type_text` |
| `type_text` | `pageId`, 目标字段（可全部省略）, `text`, `delay?`, `timeout?`, `includeSnapshot?`, `dialogPolicy?`, `promptText?` | 用键盘逐键输入文本：不传目标字段时输入到当前焦点元素（先 `click` 进 Protyle 编辑区再 `type_text`），传目标字段时先点击聚焦再输入；`delay` 为按键间隔 ms |
| `upload_file` | `pageId`, 目标字段, `files` 数组, `timeout?`, `includeSnapshot?`, `dialogPolicy?`, `promptText?` | 上传到目标 `<input type="file">`（`mode:"input"`），或点击按钮/区域触发 `filechooser` 后选择文件（`mode:"filechooser"`）。路径须在 server cwd、系统临时目录或 `--filesystem-root` 内（越界 `PATH_NOT_ALLOWED`，不存在/非普通文件 `FILE_NOT_FOUND`） |
| `press_key` | `pageId`, `key`, `dialogPolicy?`, `promptText?` | 发送按键或组合键，如 `Enter`、`Escape`、`Control+A`（长文本用 `type_text`） |
| `drag` | `pageId`, `from`（目标对象）, `to`（目标对象）, `timeout?`, `dialogPolicy?`, `promptText?` | 起点拖到终点；`from`/`to` 为严格目标对象（仅 `uid`/`selector`/`blockId`/`dataType`/`dataSubtype`；多余字段在 MCP SDK 协议路径返回 `Input validation error` 文本错误，CLI/直接 ToolHandler 调用返回 `INVALID_ARGUMENT`）；两端都是 selector 时走 Playwright `dragTo`，含 uid 时按句柄包围盒鼠标拖拽（不反推 CSS 选择器，支持 shadow DOM uid） |

动作反馈：上述动作工具及 `evaluate_script` 在动作期间收集事件（无则不输出字段）：`navigation:{url}`、`openedPages:[{pageId,url}]`（仅本页 popup 事件采纳或 `opener()` 为本页的子页，不含其它来源新页）、`dialogs:[DialogRecord]`、`consoleErrors:[ConsoleMessage]`。`includeSnapshot:true` 时返回新快照（会使该页旧 uid 失效）。`DialogRecord` 为 `{id,type,message,defaultPrompt,timestamp,action,outcome,error?}`，`action`/`outcome` 取值 `pending` / `accepted` / `dismissed`（`outcome` 另可为 `failed`）。

## 读取与调试

| 工具 | 参数 | 说明 |
|---|---|---|
| `get_css_styles` | `pageId`, 目标字段, `computedProperties?`, `customProperties?`, `pseudo?`, `includeMatchedRules?`, `includeInherited?`, `includeUserAgentRules?`, `pageSize?`, `pageIdx?` | 返回 `computed`、`inline`、`customProperties`、`missingCustomProperties`、`box`、`visible`（元素 `visible` 与快照/伪元素一致检查 `opacity`）。`pseudo` 时 `box` 直接取 CDP 伪元素四边形（未生成或四边形为空则 `box:null, visible:false`，不回退宿主、不做手写布局估算），`inline`/`tag`/`id`/`className` 归宿主。`includeMatchedRules` 返回 `matchedRules`（规则按特异性/匹配顺序由高到低排列，`pageSize` 默认 10 / `pageIdx` 默认 0 分页，`matchedRulesTotal` 为总数）与 `declarations:[{property,value,important?,resolved?}]`：`value` 去掉尾部 `!important`（移到 `important:true`），`resolved` **只在该声明含 `var()` 且能解析时出现**，值是该声明自己的 `var()` 代入当前自定义属性后的结果（不是整条属性的最终 computed 值）；不输出近似的 `active` 标签，最终生效计算值以顶层 `computed` 为准。`includeInherited` 返回带 `inheritedDepth`（1 起最近祖先）与同样 `resolved` 的 `inheritedRules`；`pseudo` 时额外包含 `inheritedDepth:0, isHost:true` 的宿主规则。默认过滤 user-agent 规则，`includeUserAgentRules:true` 保留。支持 shadow DOM 目标（UID 通过句柄在当前 CDP 会话解析节点，selector 查不到时自动回退句柄桥接） |
| `evaluate_script` | `pageId`, `function`, `format?` (function / script), `args?`, `waitForStableDom?`, `dialogPolicy?`, `promptText?` | `format:function`（默认）`function` 为函数表达式，`args` 是元素 uid 数组作参数；`format:script` 是 async 脚本体需显式 `return`。语法检查与执行都在页面侧（避免 Node/浏览器 V8 版本差异与双编译），语法错报 `INVALID_SCRIPT`，运行错报 `SCRIPT_ERROR`。`waitForStableDom`（默认 true）执行前等 DOM 静默、执行后等字体/动画落定；支持 `dialogPolicy`/`promptText` |
| `take_screenshot` | `pageId`, 目标字段, `fullPage?`, `format?` (png / jpeg), `quality?`, `filePath?`, `omitBackground?` | 传 `filePath` 只返回 `{ok,pageId,filePath,mimeType,bytes}`；不传 `filePath` 时小图返回 image content + `structuredContent`，超过约 2 MB 自动保存到 `os.tmpdir()/siyuan-devtools-artifacts` 并返回 `{ok,pageId,filePath,mimeType,bytes,autoSaved:true}`。`filePath` 只能写 cwd、系统临时目录或 `--filesystem-root`（`--allow-unrestricted-paths` 放开），否则 `PATH_NOT_ALLOWED`；`quality` 仅 jpeg |
| `list_console_messages` | `pageId`, `types?`, `pageSize?`, `pageIdx?` | 返回自上次导航以来的 console/pageerror 摘要（`id`、`type`、`text` 截断 500 字、`url`、`line`、`column`、`timestamp`）；主 frame 导航清空但 `id` 单调递增；`types` 支持 log/debug/info/error/warning |
| `get_console_message` | `pageId`, `id` | 返回 `{ok,pageId,message}`：完整文本、位置、参数摘要 `args` 与堆栈 `stack`（参数异步提取，刚产生时可能尚未补全）；未知 id 报 `CONSOLE_MESSAGE_NOT_FOUND` |
| `list_network_requests` | `pageId`, `resourceTypes?`, `methods?`, `onlyFailed?`, `urlContains?`, `pageSize?`, `pageIdx?` | 每页响应体缓存 8 MiB，只预取有明确长度且未压缩的 512 KiB 以内文本，其他按需读取。列出保留的最近 300 条网络请求摘要（跨导航保留，含 `id`/`method`/`url`/`resourceType`/`status`/`ok`/`failed`/`failure`/`mimeType`/`size`/`startedAt`/`durationMs`/`finished`）；`onlyFailed` 含网络错误与 HTTP 4xx/5xx |
| `get_network_request` | `pageId`, `id` | 返回 `{ok,pageId,request}`：请求/响应头、POST 数据、重定向来源与 `body`；文本 ≤8 KB 内联 `text`，更大文本保存为临时文件并返回 `preview`（前 2000 字）、`truncated:true` 与 `filePath`；二进制保存到 `filePath`；未知 id 报 `NETWORK_REQUEST_NOT_FOUND` |
| `list_dialogs` | `pageId`, `pageIdx?`, `pageSize?` | 分页列出最近 100 条原生 JS dialog 记录（跨导航保留）：动作期间按 `dialogPolicy` 自动处理为 `accepted`/`dismissed`；**动作之外出现的弹窗保持 `action:"pending", outcome:"pending"`，不静默取消**（不卡死阻塞读取，也不会未经同意替用户做决定） |
| `handle_dialog` | `pageId`, `id?`, `action` (accept / dismiss), `promptText?` | 显式处理仍处 `pending` 的原生弹窗（`id` 省略时处理最近一个），`promptText` 用于 `accept` prompt；返回 `{ok,pageId,dialog}`。已处理/未知 id 报 `DIALOG_NOT_FOUND`，底层 accept/dismiss 失败报 `PAGE_ACTION_FAILED`。访问页面 JS/DOM/渲染的页面工具（交互、导航、快照、CSS、截图、脚本、`get_performance_metrics`、wait_for、emulate、resize_page、`performance_start_trace`、`screencast_start`、`get_visibility_diagnostics`、`render_start_recording`、`list_animations`、`control_animations`）在存在 pending 弹窗时返回 `DIALOG_OPEN`；console/network 列表详情与页面管理、list_dialogs、handle_dialog，以及只读历史/离线结果或经 CDP 收尾的 `performance_stop_trace`、`performance_analyze_insight`、`performance_analyze_custom_track`、`screencast_stop`、`render_stop_recording`、`get_render_frame` 仍可用（避免弹窗期间无法停止后台录制），`list_pages` 和 `select_page` 可读取 `pendingDialogId`，标题可能是缓存值，外观为 `null` |
| `get_performance_metrics` | `pageId` | 返回 `{ok,pageId,url,collectedAt,now,timeOrigin,navigation,paint,largestContentfulPaint,resources,memory,browserMetrics,browserMetricsError?}`：Navigation/Paint/LCP、资源数与体积（`byInitiatorType`、`slowest` 前 5）、内存与 CDP 累计任务/脚本/布局指标；不重载页面、不录 trace |

## 环境模拟

| 工具 | 参数 | 说明 |
|---|---|---|
| `emulate` | `pageId`, `viewport?`（宽x高）, `theme?` (light / dark), `density?` (default / compact), `colorScheme?`, `reducedMotion?`, `cpuThrottlingRate?` | 整组替换：未传字段回退首次 override 前 baseline（`cpuThrottlingRate` 传 `1` 或省略即重置为不限制，`overrides.cpuThrottlingRate` 记为 `null`）。`theme` 换新主题 `<link>` 成功后才改 `data-theme-mode`；`theme`/`density` 只同步**内存态** `appearance.mode` / `appearance.compactMode`（不发 HTTP patch，不把临时模拟写进工作区配置），`density` 同时同步 `input#compactMode` 并派发 resize。`cpuThrottlingRate` 为 >=1 的正数（如 4 为 4 倍降速），经 PageDriver 复用本页生命周期 CDP 发送 `Emulation.setCPUThrottlingRate`（未用过不多发，dispose 尽力恢复 1）。overrides 在 `navigate` 与外部整页刷新（`load` 后等思源就绪）自动回放。回读时交叉校验 DOM 属性与内存配置两项（不一致报 `PAGE_ACTION_FAILED` 并尽力回滚到之前 overrides，含 CPU 倍率回滚）。`colorScheme` 用 `'no-preference'` 而非上游 `'auto'`。mobile 前端 `density:"compact"` 报 `INVALID_ARGUMENT` |
| `resize_page` | `pageId`, `width`, `height` | 只改视口宽高（不改 DPR/触摸/UA）；electron launch 改窗口内容尺寸，attach/browser 用 CDP 模拟 |

## 性能 Trace 与自定义轨

Trace 录制使用 CDP `Tracing`（`ReturnAsStream`），属于**浏览器级会话**（可能包含同一 Chrome 实例中其它标签页的活动）。本进程按 `Browser` 共享占用表避免互停；同一时间只允许一个录制者。录制在后台进行、只在 start/stop 调用期间持有 `exclusive` 队列锁（不跨调用占锁），可跨文档导航。解析使用精确版本 `@paulirish/trace_engine` 在独立 `node:worker_threads` 中按次离线执行（局部 DOMRect polyfill、拦截 stdout/stderr、限制重读文件体积，不污染 MCP；解析失败也保留原始 trace 文件）。每次离线分析读取的都是受管分析路径并在读取前重新过 PathPolicy：用户自选导出 `filePath` 时会另存一份独立的受管 `.json.gz` 缓存副本供分析（外部同名文件之后被其它页覆盖也不影响结果；该缓存副本在本页下一次 trace 完成或页面 `dispose` 时明确删除），省略路径的受管导出文件本身即隔离文件，直接复用不重复复制。

| 工具 | 参数 | 说明 |
|---|---|---|
| `performance_start_trace` | `pageId`, `reload?`, `autoStop?`, `ignoreCache?`, `filePath?` | 开始 trace 并立即返回 `{ok,pageId,recordingId,recording:true,filePath,startedAtEpochMs,safetyLimitMs,...}`（默认 `reload:false`、`autoStop:false`）。`reload:true` 复用 `McpPage.navigate` 的 reload 路径（保持 sandbox 校验与外观回放），`ignoreCache` 仅在 `reload:true` 时有效（否则 `INVALID_ARGUMENT`），刷新期间临时 `Network.setCacheDisabled` 并在 `finally` 恢复 `false` 并 detach。`autoStop:true` 启动后等待 5 秒（可被 `signal` 取消；取消/失败会尽力停止并释放 trace）后直接返回 `performance_stop_trace` 结果（另带 `autoStopped:true`）。另有固定后台安全时长上限 `safetyLimitMs`（120s，区别于 5s `autoStop`）：到时后台 seal/stop、保留录制结果并释放浏览器 owner 槽，随后 `performance_stop_trace` 可取回（带 `autoStoppedBySafetyLimit:true`）。`filePath` 须以 `.json` 或 `.json.gz` 结尾且在 PathPolicy 根目录内（立即校验并在写盘前二次校验）。start 等待期间被取消或页面关闭时，已启动成功的本会话尽力停止并释放会话与占用槽，不留 active 在后台。本页重复 start 报 `TRACE_ALREADY_RECORDING`，同浏览器其它页录制或外部 DevTools 占用报 `TRACE_CONFLICT` |
| `performance_stop_trace` | `pageId`, `filePath?` | **停止前先校验**目标路径扩展名与 PathPolicy（非法/越界直接报错且 trace 继续录制不丢失；停止后真正写盘前再复查 PathPolicy）。先注册 `Tracing.tracingComplete` 再 `Tracing.end`，读 `IO.read` 处理 `base64Encoded` 与 512 MiB 上限（连续 100 次空非 EOF 报 `IO_READ_STALLED`）后 `IO.close`（带超时）、detach；只允许 start 成功的 owner 在正常 stop 发 `end`。写盘路径优先 `filePath`，其次 start 的 `filePath`，再省略写受管临时 `.json.gz`（异步 zlib gzip 只压缩一次）。返回 `{ok,pageId,recordingId,recording:false,filePath,bytes,rawBytes,compressed,wallDurationMs,safetyLimitMs,autoStoppedBySafetyLimit,dataLossOccurred,traceFormat,summary}`；`summary` 为离线 Trace Engine 投影：`bounds`（原始微秒 `{min,max,range}`）、`metrics`、`longTasks`（`{scope,scopeNote,count,totalDurationMs,maxDurationMs,top}`，`top` 带 `pid`/`tid`）、`rendererThreadScope:{scope,description,threads:[{pid,tid,name,url}]}`（`longTasks` 与 `rendering` 只统计目标 `CrRendererMain` 主线程：优先主框架进程 `main_frame_renderer_main`，其次列出全部 `CrRendererMain` 并标 `all_renderer_main_threads`，缺线程名元数据为 `unresolved_unfiltered` 明确未过滤，不混入 GPU/浏览器线程或伪称某页主线程）、`rendering`、`insightSets`（内联最多 20 组 `[{id,name,url,bounds,metrics:{lcpMs,inpMs,cls},insights:[{id,name,title,state,category,metricSavings,wastedBytes,docs}],errors}]`，附 `insightSetsTotal`/`insightSetsTruncated`，超出内联的合法 ID 仍可查询）、`customTracks`（只含 `ExtensionTraceData`，不含 Main/Frames）。离线解析失败时 `summary:null` 并给 `parseError`/`parseErrorNote`，原始文件完整保留。无 active trace 报 `TRACE_NOT_RECORDING` |
| `performance_analyze_insight` | `pageId`, `insightSetId`, `insightName` | 仅按本页**最近一次** `performance_stop_trace` 的 `summary.insightSets` 中实际存在的 `id` 与 `insights[].name` 深入分析（不要求弹窗关闭，纯离线分析不访问 DOM）。返回 `{ok,pageId,traceRecordingId,traceFilePath,insightSetId,insightName,title,description,docs,state,category,metricSavings,wastedBytes,warnings,bounds,model,relatedEvents,relatedEventsTotal,relatedEventsTruncated}`（`model` 投影关键数值/请求/调用栈，`relatedEvents` 为有界紧凑事件与栈/URL；`metricSavings` 中 FCP/LCP/TBT/INP 为 ms，CLS 为分数）。尚无已完成 trace 报 `TRACE_NOT_FOUND`，上次解析失败报 `TRACE_PARSE_FAILED`，ID/name 不存在报 `INSIGHT_SET_NOT_FOUND` / `INSIGHT_NOT_FOUND`（消息含可用项列表），引擎计算失败项报 `INSIGHT_COMPUTE_ERROR` |
| `performance_analyze_custom_track` | `pageId`, `trackName`, `trackGroup?`, `min?`, `max?`, `pageIdx?`, `pageSize?` | 查询本页最近一次 trace 的自定义扩展轨（`performance.measure(name,{detail:{devtools:{dataType:'track-entry',track,trackGroup}}})` 或 `console.timeStamp` 产生；Main/Frames 不算 custom）。`min`/`max` 按条目起始 `ts` 过滤**trace 绝对微秒**（与 `bounds.min` 同时间轴），`min>max` 报 `INVALID_ARGUMENT`；`pageIdx` 0 起默认 0、`pageSize` 默认 50 最大 500（越界报 `INVALID_ARGUMENT`）。返回 `{total,pageIdx,pageSize,ambiguous,ambiguityHint,matchedGroups,byName:[{name,count,inclusiveDurationUs,inclusiveDurationMs,avgDurationMs,maxDurationMs}],byNameTruncated,matchedWallTimeMs,entries,availableTracks}`：`byName` 汇总过滤后全部匹配条目的 inclusive duration（重叠条目重复计入），`matchedWallTimeMs` 为合并区间后不重叠墙钟时长；条目含 `ts`/`dur`（µs）与 `startMs`/`durationMs`（相对 `bounds.min` ms）及有界 `properties`/`userDetail`。同名跨多个 `trackGroup` 且未传 `trackGroup` 时 `ambiguous:true` 并给 `ambiguityHint`（同时返回合并匹配结果，`matchedGroups` 列出分组） |

## 原生 MP4 录屏与渲染时间线

两类录制互不依赖、可同时开启；都返回唯一 `recordingId`、区分各页状态，页面关闭/`dispose` 时尽力停止录制、清除定时器/事件监听/句柄并 detach CDP，绝不把录制数据留在 `window` global 上。写盘路径全部经 PathPolicy（解析时及延迟写前）或 `defaultArtifactStore` 受管临时目录管理，页面本身不能决定写盘位置。不上传 URL/CrUX 或向外部服务发送页面数据。

| 工具 | 参数 | 说明 |
|---|---|---|
| `screencast_start` | `pageId`, `filePath?`, `browserWindow?`, `fps?` | 用 CDP `Page.startScreenRecording`（`audio:false` 不录音、不依赖 ffmpeg）开始原生 MP4 录制并立即返回 `{recordingId,recording:true,filePath,fps,captureArea,audio:false,startedAtEpochMs,maxDurationMs,...}`。`fps` 默认 15（1–60）；`browserWindow` 默认 `false`（`captureArea:'target'`），仅用户显式传 `true` 时用 `captureArea:'browserWindow'`（`--sandbox-only` 会话禁用并报 `SANDBOX_ONLY`）。`filePath` 须为 `.mp4` 且过 PathPolicy（否则 `INVALID_ARGUMENT`/`PATH_NOT_ALLOWED`）。支持跨文档导航；内置 120s 安全时长上限（到时自动停止并暂存结果供下一次 stop 取回，带 `autoStopped:true`）。旧 Chrome/Electron 不支持该 CDP 方法时明确报 `SCREENCAST_UNSUPPORTED` 并建议改用 render `screenshots` 视觉帧序列（不假造 mp4）；同页重复 start 报 `SCREENCAST_ALREADY_RECORDING` |
| `screencast_stop` | `pageId` | 调用 `Page.stopScreenRecording` 并从 start 返回的 stream handle 经 `IO.read` 读取（256 MiB 上限、`IO.close`、detach），写入 `.mp4`（start 的 `filePath` 或受管临时文件）后返回 `{ok,pageId,recordingId,recording:false,filePath,mimeType:'video/mp4',bytes,autoSaved,fps,captureArea,audio:false,clock:{startedAtEpochMs,stoppedAtEpochMs,durationMs}}`，其中 `stoppedAtEpochMs` 记录发出 stop 命令的时刻而非 IO 读完时刻，`durationMs` 不受 IO 读取耗时拉长（`screencast_start` 等待期间被取消或页面关闭时会停止本会话录屏并 close/detach，不留后台录制）。无 active 录制或会话断开报 `SCREENCAST_NOT_RECORDING`（不受 pending 弹窗阻断以便收尾） |
| `get_visibility_diagnostics` | `pageId`, 目标字段, `includeAncestors?` | 即时静态测量目标（uid/selector/语义唯一命中），**不走 settle、不滚动**。返回 `boundingBox`、`visibleBox`、`intersectionRatio`（含视口与祖先裁剪）、`ancestorClippedRatio`、`ancestorClippedBox`、`clippedEdges`（祖先四边裁掉的目标像素 px，每边 clamp 到目标自身宽/高，不是越界距离）、`viewportClippedEdges`（视口越界单独表示并 clamp 到目标宽/高）、`viewportIntersection`/`viewportIntersectionRatio`、`clippingAncestors`（当前实际裁剪到边界的祖先：`nodeId/selector/property/value/reasons/overflowX/overflowY/contain/clipBox/clippedEdges`）、`occlusion`（`elementsFromPoint` 抽样启发式：只看命中栈中目标或 composed 后代首次出现位置之前的**前方**外部元素，自身/子节点在最前即 unoccluded，后方祖先/背景绝不算遮挡；找不到目标记 `unknownPoints`，`occludedRatio` 只在已判定点计算、无已判定点为 `null`，与裁剪独立）、`visibilityReasons`/`visible`/`effectiveOpacity`、`animations` 与 `computed` 关键样式；`includeAncestors:true` 展开完整 composed `ancestors` 链（含 `establishesContainingBlock`/`skippedByContainingBlock`）。分轴 `overflow hidden/auto/scroll/clip`、`clientWidth/clientLeft`（去边框滚动条并考虑缩放）、`contain:paint/strict/content`、`overflow:clip` 的简单 px `overflow-clip-margin` 容差与逐层跟随包含块链（`cbElement===null` 时跳过上方全部非包含块祖先 overflow；static 目标中间隔了 escaped absolute/fixed 父级也按父级包含块计算；不硬编码排除 body/html）都会考虑；`clip-path`/`mask-image`（含祖先）、矩形未相交时的 `border-radius`、旋转 3D 变换只在 `suspectedEffects`/`limitations` 标疑点，不伪造精确面积 |
| `render_start_recording` | `pageId`, `targets`, `include?`, `maxDuration?` | 启动页面内连续采样并立即返回 `{recordingId,recording:true,status:'recording',targets,include,maxDurationMs,timeOrigin,startPerfNow,startEpochMs,timeNote,screenshots}`（改变会话状态且可落盘，annotations 标 `MUTATING`）。`targets` 为 1–8 个**严格目标对象**（每个三选一 `uid`/`selector`/语义，多传字段报 strict 校验错；三选一冲突报 `INVALID_TARGET`）：CSS/语义目标允许当前 0 命中稍后创建（`initialCount:0`），录制中每帧重匹配并给出 `present`/`missing`/`ambiguous`（多义不拿首个命中冒充）；静态预校验无效 CSS 报 `INVALID_SELECTOR`、当前多义报 `SELECTION_AMBIGUOUS`；`uid` 用快照句柄跟随原节点（本工具绝不 dispose 快照句柄）。`include` 默认 `["geometry","visibility","clipping","animations"]`；`occlusion` 与 `screenshots` 仅显式包含时采集——要定位短暂遮挡必须在 `include` 里显式加 `"occlusion"`，开启 `occlusion` 时即使未开 `clipping`/`geometry` 也会计算祖先裁剪 `visibleBox` 并只在 `visibleBox` 交集内抽样遮挡（被裁区域不算遮挡）。`maxDuration` 默认 `15000` ms、上限 `60000` ms（最小 50ms）：页面会话 deadline 以创建会话的 `startPerfNow` 为起点，超期后即使 timer 尚未调度也不再收录超窗 frames/markers/动画事件，`currentTMs`/`frozenTMs`/`durationMs` 固定不超过 `maxDuration`（不丢窗内尾段）；Node 侧以 `nodeStartPerf` 单调锚点计算 `remainingMs` 设独立 deadline（**不因慢 `Page.startScreencast` 启动而延后**；启动期已冻结或发生主文档导航时直接封存返回，不在新文档续录）。页面内 freeze 幂等只封存不丢数据（尾段留给后续 pull/freeze 命令取回，绝不先 drain 丢弃），并立即解除页面全部 rAF/timer/observer/交互与动画监听；同时立即发出 `Page.stopScreencast` 停止视觉帧接收（不等页内 JS、不等用户 stop），并释放句柄，后续 `get_render_frame` 只读 Node 历史、`render_stop_recording` 只归档。并发 `pull`/`getFrame` 合并到最多一个在途拉取，`freezeRequested` 后不再执行排队的 pull，`getFrame` 在冻结开始后会等待串行链最终 drain 再取值；页面主线程卡顿或尾段 freeze/drain 失败不整份报错，而是保留已有历史并标 `truncated:true` + `truncatedReasons`（如 `page_unresponsive_at_freeze`/`tail_drain_unavailable`/`navigation_interrupted`），统一把最终 `frames`/`markers`/`animationEvents` 裁到 `[0, frozenTMs]`。每会话全程上限 3600 帧 / 24000 目标样本（达上限即停止昂贵测量并冻结封存，不追加空帧）与 marker 200 条 / 动画事件 4000 条（**不因 pull 归零**），截断统一标 `truncated`/`truncatedReasons`。交互标记只记类型/时间不含键值。主文档导航立即中断（`interrupted:true`、`stopReason:'navigation'`、`truncated:true`）并同样先停止视觉帧，历史样本绝不用事后 DOM 替代。每页同时只能有一个 active 录制（重复 start 报 `RENDER_ALREADY_RECORDING`） |
| `render_stop_recording` | `pageId`, `recordingId?` | 对已冻结录制做收尾归档（也可显式传已结束录制的 `recordingId` 幂等取回）。写入 `samplesFilePath` 的归档 JSON（异步 zlib gzip 压缩）含**全量 `frames`、`markers` 与全量未裁剪的 `summary.events`/`summary.interactionMarkers`（`summary.eventsTruncated:false`）**，最终 `frames`/`markers`/`animationEvents` 均限制在 `[0, frozenTMs]` 窗口内；MCP 只回**紧凑预览**：`events`（最多 50 条：优先保留前 20 条裁剪类 `clipping`/`viewport_clipping` 与前 10 条遮挡 `occlusion`，其余按时间序补齐到 50 后再按 `startMs` 排序；`clippingEventsTruncated`/`occlusionEventsTruncated`/`eventsTruncated`/`previewTruncated` 均按最终实际入选数计算，附 `eventsTotal`/`clippingEventsTotal`/`occlusionEventsTotal`）、`frameStats`（均值/中位/p95/最大间隔、>32/50/100ms 次数与最长间隔 top10）、`motion`（`maxSpeedPxPerSec` 与最多 4 条 `topDisplacementJumps` 预览，考虑 `dt` 且只算同一节点身份）、`interactionMarkers`（最多 20 条及 total/truncated）、`timeBase`、`interrupted`/`truncated`（录制采样截断）/`truncatedReasons`/`stopReason`/`limitations` 和 `screenshots`（最多 3 张预览帧 + `framesTruncated` + 全量索引 `indexFilePath` 与 `count`/`totalBytes`）。`events` 中 DOM 祖先裁剪事件形如 `{type:'clipping',target,targetIndex,startMs,endMs,previousCleanMs,peakMs,edge,maxClippedPx,minIntersectionRatio,suspectedAncestor:{selector,property,value,nodeId}}`：以目标 `nodeId` 连续性分段，对有稳定 `nodeId` 的祖先只按 `祖先 nodeId + edge` 分组（无祖先 nodeId 回退 selector）——同一祖先 class 变化不分裂、同 class 不同祖先 `nodeId` 不同不混并、目标节点替换/missing/大断档分段且新段 `previousCleanMs:null`，`previousCleanMs` 只指同一目标身份上一个实际 present 且该边未被该源裁剪的样本；`suspectedAncestor` 的 `selector`/`property`/`value` 取 `peakMs` 帧的值，两个离散峰不合并；视口越界单独输出 `{type:'viewport_clipping',viewport:true,edge,startMs,endMs,previousCleanMs,peakMs,maxClippedPx,...}`（不带 `suspectedAncestor`，不归因 DOM 祖先）。短暂遮挡区间 `{type:'occlusion',target,targetIndex,startMs,endMs,peakMs,maxOccludedRatio,occluders,occludedPoints,decidedPoints,heuristic:true}` **仅在 `include` 显式含 `occlusion` 时**聚合，免去遍历 gzip 逐帧找遮挡：`occludedPoints`/`decidedPoints`（`occludedPoints+unoccludedPoints`）与 `occluders`（上限 5 个）均取自峰值帧；只在 `present`、`decidedPoints>0`、`occludedRatio>0` 且未完全裁掉（`visibleBox` 非零、`intersectionRatio>0`）时累计，遇遮挡比例归零/`occludedRatio:null` 无法判定/`missing`/目标 `nodeId` 替换/采样大断档即关闭当前段，绝不把 unknown/null 或已裁区域算作遮挡，也不改变 `visible` 定义；因此 stop 返回后可直接取 `peakMs` 调 `get_render_frame` 核对 `targets[0].sample.occlusion`。另有 `node_appeared`/`node_replaced`/`node_removed`/`node_ambiguous`/`visibility_change` 及真实 `playState` 与 `finish`/`cancel` 事件判定的 `animation_start`/`animation_end`/`animation_cancel`：持有 `Animation` 引用监听并读真实状态，无 fill 动画 finish 后被 `getAnimations` 移除仍记 `end` 不伪造 `cancel`；**同一 `Animation` 对象 `finished`/`cancelled` 后再次 `a.play()` 重播会开启新一轮并各记一对 start/end**，普通 `pause`→`play`（resume）不算新一轮；初始 `paused` 后首次播放记第一次 `start`，录制前已 `finished` 且 fill 保持的旧动画只在 `sample.animations` 出现、不伪造 `animation_end`；真正 `cancel` 与非 fill 正常 `end` 各自唯一，`animation` 内含分段 easing `keyframes` 与 `currentTimeMs`，freeze 清理监听不伪造终态。无 active 且未传 `recordingId` 报 `RENDER_NOT_RECORDING`；未知或传错页的 ID 报 `RECORDING_NOT_FOUND`；被挤出保留窗口（每页保留最近 2 份已结束录制）报 `RECORDING_EXPIRED` |
| `get_render_frame` | `pageId`, `recordingId`, `timeMs` | 查询录制起点后 `timeMs` 毫秒的最近**已存历史样本**（若录制仍 active 只拉取页面样本缓冲，从不查询实时 DOM 还原历史；已结束录制只读 Node 内存）。返回 `{recordingId,status,stopReason,interrupted,recordingDurationMs,timeBase,requestedTimeMs,targets:[{targetIndex,target,requestedTimeMs,actualTimeMs,deltaMs,absDeltaMs,epochMs,perfNowMs,sample}],screenshot,screenshotNote,nearbyMarkers}`：`sample` 含该刻真实 `boundingBox`/`visibleBox`/`clippingAncestors`/`clippedEdges`/`computed`/`animations`/`occlusion` 等证据；`screenshot`（仅录制开启 `screenshots` 且存在窗口内已落盘帧时非空）为最近的 JPEG 视觉帧 `{filePath,timeMs,epochMs,deltaMs,approx,index}`，与几何样本按 epoch 就近关联、**不承诺一一对应**；视觉帧只索引落在 `[0,maxDuration]` 时间窗内的帧（超窗迟到帧仍 ack 但不写入索引），`screenshotNote` 明确区分“未开启 `screenshots`”与“已开启 `screenshots` 但请求时刻附近暂无窗口内 JPEG 帧（可能画面无变化未出新帧、超窗帧被过滤或已冻结）”，不会把已开启误报成未开启。`timeMs < 0` 报 `INVALID_ARGUMENT`，超出 `[0, recordingDurationMs]` 报 `RENDER_TIME_OUT_OF_RANGE`；`recordingId` 语义同 `render_stop_recording`（`RECORDING_NOT_FOUND` / `RECORDING_EXPIRED`）。视觉帧经独立 CDP `Page.startScreencast`（JPEG 70，每 2 帧抽 1）采集、收帧立即 `Page.screencastFrameAck`、上限 800 帧 / 80 MiB 并及时停止清理，不滚动、不等 settle/动画结束；普通无 `screenshots` 录制完全不开启屏幕采集 |

时间基准：render 样本 `tMs` / `timeMs` / `startMs` / `endMs` / `peakMs` 均为相对录制起点的毫秒（`performance.now()` 差值），对应 epoch 毫秒约为 `timeOrigin + startPerfNow + tMs`（即 `startEpochMs + tMs`）。trace 的 `bounds` 与 custom track 的 `ts`/`min`/`max` 为 Chrome 单调时钟绝对微秒（µs），条目同时提供相对 `bounds.min` 的毫秒字段。视觉帧是 `screenshots` 显式 opt-in 采集的独立 screencast 帧；`take_screenshot` 仍按默认语义等 DOM 稳定与 settle。裁剪量、遮挡抽样、帧间隔长间隔与位移速度/跃变均为**诊断证据而非因果定论**（可疑裁剪不等于错误，曲线跃变可能来自动画本身或采样间隔）。

## 动画控制

基于 Web Animations API（支持 CSS transition、CSS animation、WAAPI `element.animate`），**不接管任意 JS 自绘 `requestAnimationFrame` 动画**。默认 `take_screenshot` / `settle` 语义不变（`settle` 对暂停动画最多等 1.5s 超时后继续截图，不会替用户恢复动画）。为避免把用户桌面留在暂停/慢放态，`pause`/`seek`/慢放后请显式恢复（`resume` + `setPlaybackRate` 为 `1`）。

| 工具 | 参数 | 说明 |
|---|---|---|
| `list_animations` | `pageId`, 目标字段（可全部省略）, `subtree?` | 不传目标字段时枚举 `document.getAnimations()`；指定唯一目标（uid/selector/语义）时用该真实节点的 `getAnimations({subtree})`（`subtree` 默认 false）。返回 `{ok,pageId,target,subtree,scope,count,totalCount,truncated,animations}`：每条含 `id`（WAAPI 指定 id 时返回）、`type`（`css-transition`/`css-animation`/`waapi`）、`name`/`transitionProperty`/`animationName`、`playState`、`currentTimeMs`、`playbackRate`、`startTimeMs`、`durationMs`/`infiniteDuration`/`autoDuration`、`delayMs`、`iterations`/`iterationsInfinite`、`progress`、`easing`、`target` 与有界 `keyframes`（最多 24 帧，含每段 `offset`/`computedOffset`（`offset` 为 null 时仍保留计算偏移）/`easing`/属性值）。无限时长等 Infinity 与非 JSON 值转为 `null` 并配布尔标记，不直接输出 `Infinity`；列表最多返回 200 条（`totalCount`/`truncated`） |
| `control_animations` | `pageId`, 目标字段（或 `all`）, `subtree?`, `all?`, `action`, `timeMs?`, `playbackRate?` | `action` 为 `pause` / `resume` / `seek` / `setPlaybackRate`。**必须指定目标字段或显式 `all:true`**（二者互斥；都不传报 `INVALID_TARGET`，同时传报 `INVALID_ARGUMENT`）。条件参数严格校验：`seek` 必须给 `timeMs`（>=0，先 `pause` 再设 `currentTime` 停在对应本地时间便于截图）且不能给 `playbackRate`；`setPlaybackRate` 必须给 `playbackRate`（`0 < rate <= 100`，支持慢放与恢复 1）且不能给 `timeMs`（违例报 `INVALID_ARGUMENT`）；`pause`/`resume` 不接受 `timeMs`/`playbackRate`。对所有匹配动画执行动作，返回 `{ok,action,target,affectedTotal,returnedCount,resultsTruncated,animations,failures,failuresTotal,hint}`（详情最多返回前 100 条动画，`failures` 上限 20 条，`hint` 提醒恢复方法） |

## 与上游 Chrome DevTools MCP 的关键语义差异

- 上游页面工具默认要求 `pageId`，本项目页面工具允许省略 `pageId` 走选中页。
- 上游 `take_snapshot` 以 AX 树为主、uid 跨快照按后端节点复用；本项目默认 DOM 快照（便于拿思源 `data-*` 属性），同一页面新快照严格作废旧 uid，`accessibility` 为可选模式。本项目 `structuredContent` 默认返回，上游由 `--experimentalStructuredContent` 控制。
- 上游原生 dialog 默认全部保持未处理并提供 `handle_dialog`；本项目动作期间默认按 `dialogPolicy`（默认 dismiss）立即处理以免自动化挂起，但**动作之外保持 pending**，处理模型（`handle_dialog` + 交互工具 `DIALOG_OPEN` 阻断）与上游一致。
- `emulate` 增加思源 `theme`/`density` 与 `cpuThrottlingRate` 语义（1 或省略重置为不节流，`overrides` 中为 `null`），`colorScheme` 枚举为 `light`/`dark`/`no-preference`。
- 相比上游的性能 trace/录屏，本项目额外提供中途短暂裁剪时间线（`render_start_recording`/`get_render_frame`/`render_stop_recording`/`get_visibility_diagnostics`）与自定义扩展轨分析（`performance_analyze_custom_track`）；`performance_stop_trace` 摘要放在 `summary` 字段（含原始微秒 `bounds`）并同时落盘完整原始 trace 文件。

## 常见错误码

- `PAGE_NOT_FOUND`：pageId 不存在，先 `list_pages` / `new_page`。
- `STALE_UID`：uid 过期、来自同页旧快照或元素已移除；重新 `take_snapshot`。
- `PAGE_CLOSED`：目标页面已关闭或连接断开；`wait_for` 期间关闭也报此码。
- `PAGE_ACTION_FAILED`：页面动作、主题/外观应用校验、弹窗处理或桥接失败。
- `DIALOG_OPEN`：页面有动作外遗留的 pending CDP 弹窗；先用 `handle_dialog` 处理再执行访问页面 JS/DOM 的工具。
- `DIALOG_NOT_FOUND`：`handle_dialog` 指定的 id 不存在或已被处理，或当前无 pending 弹窗。
- `PATH_NOT_ALLOWED`：写入或上传读取路径不在允许的根目录内。
- `FILE_NOT_FOUND`：`upload_file` 文件不存在或不是普通文件。
- `SELECTION_AMBIGUOUS` / `INVALID_TARGET` / `ELEMENT_NOT_FOUND`：目标互斥、多命中或找不到。
- `READY_TIMEOUT`：思源前端在超时内未就绪。
- `WAIT_TIMEOUT`：`wait_for` 确实等到超时。
- `CONSOLE_MESSAGE_NOT_FOUND` / `NETWORK_REQUEST_NOT_FOUND`：详情工具收到未知或已清空 id。
- `BROWSER_LAUNCH_FAILED`：Chrome 启动失败（检查安装与 `SIYUAN_DEVTOOLS_BROWSER_CHANNEL`）。
- `CLIENT_NOT_RUNNING`：`target:"electron"` 的 `new_page` 在没有可连接桌面客户端时返回；先调用 `launch_client`。
- `SIYUAN_SERVER_UNAVAILABLE`：browser 目标 URL/默认内核不可达（`new_page` 不再自动拉起）；先 `launch_client`、`sandbox_start` 或显式 `url`。
- `AMBIGUOUS_KERNEL` 表示多个内核同时可用，显式传 `url`。`SANDBOX_NOT_RUNNING` 表示需先启动沙盒。
- `SANDBOX_ONLY` 表示服务限制了桌面目标、显式导航地址与共享目录，请使用自己的沙盒入口。
- `WORKSPACE_UNVERIFIED` 表示无法核实指定的工作空间。未指定时，未知的 `workspaceDir` 为 `null`。
- `WORKSPACE_MISMATCH`：`launch_client` 或 electron `new_page` 传入的 `workspace` 与 attach 到的客户端实际工作空间不一致。
- `SANDBOX_START_FAILED`：沙盒内核启动失败、提前退出、`getWorkspaceInfo` 归属校验不符或就绪超时（消息含 `kernel.log` 尾部）。
- `SOURCE_WORKSPACE_INVALID` / `KERNEL_NOT_FOUND`：源工作空间缺少 `conf/conf.json` / 找不到 `SiYuan-Kernel` 可执行文件（在服务启动时指定 `--kernel-path`）。
- `ELECTRON_NOT_FOUND`：找不到思源桌面可执行文件。
- `ELECTRON_ATTACH_REQUIRED`：已有桌面客户端运行但 `DevToolsActivePort` 无效；关闭后用 `launch_client` 启动、显式指定端点或用沙盒/browser。
- `ELECTRON_ATTACH_FAILED` / `ELECTRON_INVALID_ENDPOINT`：显式 CDP 地址连接失败或不合法（仅 loopback http/https）。
- `ELECTRON_DEBUG_PORT_UNAVAILABLE`：`launch_client` 启动后未能从 `DevToolsActivePort` 读到有效端口。
- `ELECTRON_LAUNCH_FAILED` / `ELECTRON_ATTACH_NO_WINDOW`：桌面端启动失败，或调试连接上找不到 `/stage/build/app/` 主窗口。
- `INVALID_ARGUMENT` / `INVALID_VIEWPORT` / `INVALID_URL` / `INVALID_SCRIPT` / `SCRIPT_ERROR` / `NO_HISTORY`：参数或脚本/导航错误。
- `CANCELLED`：请求被取消（`AbortSignal`）；底层已开始动作会继续占住队列直到结束（trace start 等内部会尽力中止录制并释放资源）。
- `TRACE_ALREADY_RECORDING` / `TRACE_CONFLICT` / `TRACE_NOT_RECORDING`：本页重复开始 trace、同浏览器其它页/外部 DevTools 占用 Tracing、本页无 active trace 时 stop。
- `IO_READ_STALLED` / `IO_READ_TIMEOUT` / `TRACE_FILE_TOO_LARGE`：CDP IO 连续空块非 EOF 停滞、IO 读取超时、trace 文件超出大小上限。
- `TRACE_NOT_FOUND` / `TRACE_PARSE_FAILED` / `INSIGHT_SET_NOT_FOUND` / `INSIGHT_NOT_FOUND` / `INSIGHT_COMPUTE_ERROR`：本页尚无已完成 trace、上次 trace 离线解析失败、insightSetId/insightName 不在上次摘要中或该 insight 引擎计算失败。
- `SCREENCAST_ALREADY_RECORDING` / `SCREENCAST_NOT_RECORDING` / `SCREENCAST_UNSUPPORTED`：本页重复开始原生 MP4、无录制时 stop、浏览器/Electron 不支持 `Page.startScreenRecording`（改用 render `screenshots` 视觉帧）。`--sandbox-only` 下 `browserWindow:true` 报 `SANDBOX_ONLY`。
- `RENDER_ALREADY_RECORDING` / `RENDER_NOT_RECORDING` / `RECORDING_NOT_FOUND` / `RECORDING_EXPIRED` / `RENDER_TIME_OUT_OF_RANGE` / `RECORDING_NO_SAMPLES`：render 录制重复开始、无 active 时 stop、recordingId 未知或属于其它页、超出每页 2 份已结束保留窗口被过期淘汰、timeMs 超出录制时间范围、录制尚无样本。

CLI 按单工具 input schema 指纹与 daemon 对比，不兼容时阻断该工具调用；修改工具 schema 或升级包导致指纹变化后，需执行 `sdc start` 重启旧 daemon 后再调用（MCP stdio 每次会话独立加载，无此要求）。

## 桌面端与沙盒环境变量

- `SIYUAN_DEVTOOLS_TARGET`：默认目标，`electron`（默认）或 `browser`。
- `SIYUAN_DEVTOOLS_ELECTRON_PATH`：桌面端可执行文件路径；显式指定后若不存在直接报错（`ELECTRON_NOT_FOUND`），不回退其它自动候选。
- `SIYUAN_DEVTOOLS_ELECTRON_CDP_URL` / `SIYUAN_DEVTOOLS_ELECTRON_PORT`：显式 attach 地址/端口；未配置时默认读取 `DevToolsActivePort` 并校验后连接。
- `SIYUAN_DEVTOOLS_KERNEL_PATH` 指定服务端内核程序路径，CLI 参数为 `--kernel-path`。
- `SIYUAN_DEVTOOLS_SANDBOX_ONLY=1` 或 `--sandbox-only` 禁止桌面连接和共享目录，`new_page` 只接受活动沙盒，`navigate_page` 会核实原沙盒的 ID 和地址。跨沙盒弹出页会被关闭。该选项不隔离脚本和系统权限。
- `SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE` 为 `launch_client` 和 Electron `new_page` 指定默认工作空间。工具参数 `workspace` 优先于 `--workspace` 和环境变量。

## browser 环境变量

- `SIYUAN_PORT`：browser 默认思源端口，默认 `6806`；目标不可达报 `SIYUAN_SERVER_UNAVAILABLE`（不自动拉起桌面端）。
- `SIYUAN_DEVTOOLS_HEADED`：默认有头 Chrome；设为 `0` / `false` / `no` / `off` 时使用 headless。
- `SIYUAN_DEVTOOLS_BROWSER_CHANNEL`：Chrome channel，默认 `chrome`（可用 `msedge` 等）。
- `SIYUAN_DEVTOOLS_ALLOW_INSECURE`：设为 `1` 允许非 loopback 明文 HTTP。
- `SIYUAN_DEVTOOLS_ALLOW_UNRESTRICTED_PATHS`：设为 `1` 放开 `filePath` 与上传路径根限制。
- `SIYUAN_DEVTOOLS_FILESYSTEM_ROOT`：追加允许读写文件的根目录。
