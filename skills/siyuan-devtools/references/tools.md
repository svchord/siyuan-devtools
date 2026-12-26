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
| `launch_client` | `workspace?`, `timeout?` | 显式启动或连接真实桌面客户端（`SiYuan.exe`）：幂等，先 attach（`DevToolsActivePort` 或显式 CDP 端点），未运行且无占用进程时才 launch（`--remote-debugging-port=0`）。通过主窗口同源请求读取工作空间，传 `workspace` 时校验一致（不符报 `WORKSPACE_MISMATCH`，无法核实报 `WORKSPACE_UNVERIFIED`）。采纳主窗口并设为选中页，返回 `{mode:"launch"\|"attach", page:PageInfo, workspaceDir, kernelUrl, kernelPort}`；缓存 `kernelUrl` 供后续 browser `new_page` 缺省使用。MCP 退出时 attach 的客户端不关闭，本次 launch 的客户端关闭 |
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
| `drag` | `pageId`, `from`（目标对象）, `to`（目标对象）, `timeout?`, `dialogPolicy?`, `promptText?` | 起点拖到终点；两端都是 selector 时走 Playwright `dragTo`，含 uid 时按句柄包围盒鼠标拖拽（不反推 CSS 选择器，支持 shadow DOM uid） |

动作反馈：上述动作工具及 `evaluate_script` 在动作期间收集事件（无则不输出字段）：`navigation:{url}`、`openedPages:[{pageId,url}]`、`dialogs:[DialogRecord]`、`consoleErrors:[ConsoleMessage]`。`includeSnapshot:true` 时返回新快照（会使该页旧 uid 失效）。`DialogRecord` 为 `{id,type,message,defaultPrompt,timestamp,action,outcome,error?}`，`action`/`outcome` 取值 `pending` / `accepted` / `dismissed`（`outcome` 另可为 `failed`）。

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
| `handle_dialog` | `pageId`, `id?`, `action` (accept / dismiss), `promptText?` | 显式处理仍处 `pending` 的原生弹窗（`id` 省略时处理最近一个），`promptText` 用于 `accept` prompt；返回 `{ok,pageId,dialog}`。已处理/未知 id 报 `DIALOG_NOT_FOUND`，底层 accept/dismiss 失败报 `PAGE_ACTION_FAILED`。所有访问页面 JS/DOM/渲染的页面工具（交互、导航、快照、CSS、截图、脚本、性能、wait_for、emulate、resize_page）在存在 pending 弹窗时返回 `DIALOG_OPEN`；console/network 列表详情与页面管理、list_dialogs、handle_dialog 仍可用，`list_pages` 和 `select_page` 可读取 `pendingDialogId`，标题可能是缓存值，外观为 `null` |
| `get_performance_metrics` | `pageId` | 返回 `{ok,pageId,url,collectedAt,now,timeOrigin,navigation,paint,largestContentfulPaint,resources,memory,browserMetrics,browserMetricsError?}`：Navigation/Paint/LCP、资源数与体积（`byInitiatorType`、`slowest` 前 5）、内存与 CDP 累计任务/脚本/布局指标；不重载页面、不录 trace |

## 环境模拟

| 工具 | 参数 | 说明 |
|---|---|---|
| `emulate` | `pageId`, `viewport?`（宽x高）, `theme?` (light / dark), `density?` (default / compact), `colorScheme?`, `reducedMotion?` | 整组替换：未传字段回退首次 override 前 baseline。`theme` 换新主题 `<link>` 成功后才改 `data-theme-mode`；`theme`/`density` 只同步**内存态** `appearance.mode` / `appearance.compactMode`（不发 HTTP patch，不把临时模拟写进工作区配置），`density` 同时同步 `input#compactMode` 并派发 resize。overrides 在 `navigate` 与外部整页刷新（`load` 后等思源就绪）自动回放（视口 CDP 模拟跨刷新保持）。回读时交叉校验 DOM 属性与内存配置两项（不一致报 `PAGE_ACTION_FAILED` 并尽力回滚到之前 overrides）。`colorScheme` 用 `'no-preference'` 而非上游 `'auto'`。mobile 前端 `density:"compact"` 报 `INVALID_ARGUMENT` |
| `resize_page` | `pageId`, `width`, `height` | 只改视口宽高（不改 DPR/触摸/UA）；electron launch 改窗口内容尺寸，attach/browser 用 CDP 模拟 |

## 与上游 Chrome DevTools MCP 的关键语义差异

- 上游页面工具默认要求 `pageId`，本项目页面工具允许省略 `pageId` 走选中页。
- 上游 `take_snapshot` 以 AX 树为主、uid 跨快照按后端节点复用；本项目默认 DOM 快照（便于拿思源 `data-*` 属性），同一页面新快照严格作废旧 uid，`accessibility` 为可选模式。本项目 `structuredContent` 默认返回，上游由 `--experimentalStructuredContent` 控制。
- 上游原生 dialog 默认全部保持未处理并提供 `handle_dialog`；本项目动作期间默认按 `dialogPolicy`（默认 dismiss）立即处理以免自动化挂起，但**动作之外保持 pending**，处理模型（`handle_dialog` + 交互工具 `DIALOG_OPEN` 阻断）与上游一致。
- `emulate` 增加思源 `theme`/`density` 语义，`colorScheme` 枚举为 `light`/`dark`/`no-preference`。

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
- `CANCELLED`：请求被取消（`AbortSignal`）；底层已开始动作会继续占住队列直到结束。

## 桌面端与沙盒环境变量

- `SIYUAN_DEVTOOLS_TARGET`：默认目标，`electron`（默认）或 `browser`。
- `SIYUAN_DEVTOOLS_ELECTRON_PATH`：桌面端可执行文件路径。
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
