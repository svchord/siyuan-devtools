# 工具参考

页面级工具的 `pageId` 可省略：省略时使用 `select_page` 选中的当前页面，显式传入则按 `pageId` 路由；`select_page` / `close_page` 仍必须显式传 `pageId`。元素目标支持三种写法（互斥）：

- `uid`：最近一次 `take_snapshot` 返回的 uid（推荐）。
- `selector`：CSS 选择器，必须唯一命中一个元素。
- 思源语义定位：`blockId`（匹配 `data-node-id`）、`dataType`（匹配 `data-type`，如 `NodeParagraph` / `NodeHeading` / `NodeListItem`）、`dataSubtype`（匹配 `data-subtype`，如 `h2`）；可组合为 `[data-node-id=...][data-type=...]`，命中必须唯一。

所有工具对象结果同时通过 MCP `structuredContent` 返回（`content` 仍保留兼容文本）；失败统一为 `{code,message}`。动作类工具（`click` / `hover` / `fill` / `press_key` / `drag` / `evaluate_script`）执行后做 DOM 稳定等待（`includeSnapshot` 时再做视觉落定），并在确实发生事件时附带：`navigation:{url}`、`openedPages:[{pageId,url}]`、`dialogs:[DialogRecord]`、`consoleErrors:[ConsoleMessage]`；没有发生就不输出这些字段。`DialogRecord` 为 `{id,type,message,defaultPrompt,timestamp,action,outcome,error?}`；动作与 `navigate_page` 支持 `dialogPolicy:"dismiss"|"accept"`（默认取消）和 `promptText`（仅 accept 且 prompt 生效，默认空字符串），`beforeunload` 也可按策略接受/取消。

## 页面与会话

| 工具 | 参数 | 说明 |
|---|---|---|
| `list_pages` | 无 | 返回 `{pages:[{pageId,url,title,selected,target,electronMode,frontend,viewport,device,theme,density,overrides,isolatedContext}]}`；`theme`/`density` 是页面现读到的外观，`overrides` 是完整 emulation override 集合（requested：viewport/theme/density/colorScheme/reducedMotion）；不启动浏览器或桌面客户端 |
| `new_page` | `target?` (`electron`/`browser`), `url?`, `frontend?` (`app`/`desktop`/`mobile`), `viewport?`, `device?`, `theme?`, `density?`, `isolatedContext?`, `workspace?`, `timeout?` | 默认 `target:"electron"` + `frontend:"app"`：attach/启动桌面客户端并采纳主窗口（`/stage/build/app/`）。默认必须读取 Electron `DevToolsActivePort`（`SiYuan-Electron/DevToolsActivePort`）并校验 `/json/version`；显式 `--electron-cdp-url`/`--electron-port` 优先。MCP launch 固定 `--remote-debugging-port=0`，启动后必须从 `DevToolsActivePort` 读取实际端口（读不到报 `ELECTRON_DEBUG_PORT_UNAVAILABLE`），可跨会话复用。`target:"browser"` 时用有头 Chrome 打开思源前端，默认 URL `http://127.0.0.1:${SIYUAN_PORT:-6806}/stage/build/<frontend>/`、`frontend:"desktop"`，默认 URL 内核不可达时自动拉起桌面端（`workspace` 仅此时生效）。`electron` 不接受 `url`/`device`/`isolatedContext`；`frontend:"desktop"`/`"mobile"` 未显式传 `target` 时自动走 browser。`frontend:"mobile"` + `density:"compact"` 报 `INVALID_ARGUMENT`。页面运行期间新打开的 popup / Electron 窗口会被自动发现并注册（不抢占当前选中页） |
| `select_page` | `pageId`（必填）, `bringToFront?` | 设为当前选中页；`bringToFront` 带到前台 |
| `close_page` | `pageId`（必填） | browser 关闭页面（最后一个不能关）；electron 只解除 MCP 跟踪、不关闭桌面窗口，且同一窗口之后不会被自动发现重新注册 |
| `navigate_page` | `pageId`, `type?` (`url` / `back` / `forward` / `reload`), `url?`, `timeout?`, `dialogPolicy?`, `promptText?` | 导航后只回放该页显式请求过的 `theme` / `density` override，不改没请求过的外观；等待思源前端就绪；结果可附带 `dialogs` / `consoleErrors` 等动作反馈 |
| `wait_for` | `pageId`, `text[]`, `visible?`, `timeout?` | 等待任一文本出现；`visible:true` 要求匹配元素可见；页面关闭报 `PAGE_CLOSED`，取消保留取消错误 |

## 快照与交互

| 工具 | 参数 | 说明 |
|---|---|---|
| `take_snapshot` | `pageId`, `mode?` (`dom` / `accessibility`), `selector?`, `verbose?`, `maxElements?` | 默认 `mode:"dom"` 生成紧凑 DOM 快照，保留思源 `data-node-id`/`data-type` 等业务属性并给可交互/语义元素分配 `[uid=<快照代次>_<序号>]`（如 `1_12`；每次换新代次，旧 uid 报 `STALE_UID`）；`mode:"accessibility"` 通过 CDP 读取完整 AX 树生成角色/名称/状态文本并尽量映射回元素 uid（静态文本行不带 uid，shadow DOM 元素无 CSS selector，drag/伪元素 CDP 定位需改用 dom 快照或 selector）；`selector` 只抓子树；默认上限 300。`content` 是快照文本，`structuredContent` 为 `{pageId,mode,snapshot,count,truncated}` |
| `click` | `pageId`, `uid?` / `selector?` / `blockId?`+`dataType?`+`dataSubtype?`, `dblClick?`, `button?` (`left`/`right`/`middle`), `timeout?`, `includeSnapshot?`, `dialogPolicy?`, `promptText?` | 点击元素；动作后等待页面落定；可按 dialogPolicy accept/dismiss 原生弹窗 |
| `hover` | `pageId`, 目标字段, `timeout?`, `includeSnapshot?`, `dialogPolicy?`, `promptText?` | 悬停 |
| `fill` | `pageId`, 目标字段, `value`, `timeout?`, `includeSnapshot?`, `dialogPolicy?`, `promptText?` | 填 input/textarea/contenteditable；`select` 则选择选项；`value:""` 清空 |
| `press_key` | `pageId`, `key`, `dialogPolicy?`, `promptText?` | 发送按键，如 `Enter`、`Escape`、`Control+A` |
| `drag` | `pageId`, `from:<目标对象>`, `to:<目标对象>`, `timeout?`, `dialogPolicy?`, `promptText?` | 从起点元素拖到终点元素 |

## 读取与调试

| 工具 | 参数 | 说明 |
|---|---|---|
| `get_css_styles` | `pageId`, 目标字段, `computedProperties?`, `customProperties?`, `pseudo?`, `includeMatchedRules?`, `includeInherited?`, `includeUserAgentRules?`, `pageSize?`, `pageIdx?` | 返回 `computed`、`inline`、`customProperties`、`missingCustomProperties`、`box`、`visible`；传 `pseudo` 时 `computed`/`customProperties`/`box`/`visible` 属于伪元素（未渲染时 `box:null`、`visible:false`），`tag`/`id`/`className`/`inline` 始终属于宿主元素。传 `includeMatchedRules` 返回 `matchedRules`（`{selector,source,url?,line,origin,media?,declarations:[{property,value,important?,active,resolved?}]}`）与 `matchedRulesTotal`；传 `includeInherited` 返回带 `inheritedDepth` 的 `inheritedRules` 与 `inheritedRulesTotal`（传 `pseudo` 时从宿主开始）。规则按 `pageSize?`（默认 10）/`pageIdx?`（默认 0）分页；默认过滤 user-agent 规则，`includeUserAgentRules:true` 保留 |
| `evaluate_script` | `pageId`, `function`, `format?` (`function`/`script`), `args?`, `waitForStableDom?`, `dialogPolicy?`, `promptText?` | `format:function`（默认）时 `function` 是函数表达式，`args` 是 uid 数组并作为参数传入；`format:script` 时是 async 脚本体，需 `return`；可按 dialogPolicy 处理脚本触发的原生弹窗 |
| `take_screenshot` | `pageId`, 目标字段, `fullPage?`, `format?` (`png`/`jpeg`), `quality?`, `filePath?`, `omitBackground?` | 传了 `filePath` 只返回 `{ok,pageId,filePath,mimeType,bytes}`；不传 `filePath` 时返回 image content + `structuredContent`，但超过约 2 MB 的大图会自动保存到 `os.tmpdir()/siyuan-devtools-artifacts` 并返回 `{ok,pageId,filePath,mimeType,bytes,autoSaved:true}`（不内联 base64）。`filePath` 只能写入 cwd、系统临时目录或 `--filesystem-root`（`--allow-unrestricted-paths` 可放开），否则报 `PATH_NOT_ALLOWED` |
| `list_console_messages` | `pageId`, `types?`, `pageSize?`, `pageIdx?` | 返回自上次导航以来的 console/pageerror 消息摘要（`id`、`type`、`text`（超长截断）、`url`、`line`、`column`、`timestamp`）；主 frame 导航会清空消息但 `id` 继续单调递增 |
| `get_console_message` | `pageId`, `id` | 返回 `{ok,pageId,message}`：单条消息完整文本、位置、参数摘要 `args` 与堆栈 `stack`；未知 id 报 `CONSOLE_MESSAGE_NOT_FOUND` |
| `list_network_requests` | `pageId`, `resourceTypes?`, `methods?`, `onlyFailed?`, `urlContains?`, `pageSize?`, `pageIdx?` | 列出最近 300 条网络请求摘要（跨导航保留，含 `id`/`method`/`url`/`resourceType`/`status`/`ok`/`failed`/`failure`/`mimeType`/`size`/`startedAt`/`durationMs`/`finished`）；`onlyFailed` 包含网络错误与 HTTP 4xx/5xx |
| `get_network_request` | `pageId`, `id` | 返回 `{ok,pageId,request}`：请求/响应头、POST 数据、重定向来源与 `body`；文本响应体不超过约 8 KB 时内联 `text`，超过时保存到 `os.tmpdir()/siyuan-devtools-artifacts` 并返回 `preview`、`truncated:true` 与 `filePath`；二进制响应体返回摘要与 `filePath`；未知 id 报 `NETWORK_REQUEST_NOT_FOUND` |
| `list_dialogs` | `pageId`, `pageIdx?`, `pageSize?` | 分页列出页面生命周期内的原生 JS dialog 记录（跨导航保留，最多 100 条）；每条为 `{id,type,message,defaultPrompt,timestamp,action,outcome,error?}`；动作之外的延迟弹窗默认 `dismissed` 并记录于此 |
| `get_performance_metrics` | `pageId` | 返回 `{ok,pageId,url,collectedAt,now,timeOrigin,navigation,paint,largestContentfulPaint,resources,memory,browserMetrics,browserMetricsError?}`：Navigation/Paint/LCP 时间、资源请求数与传输体积（`byInitiatorType`、最慢 5 条 `slowest`）、内存、CDP 累计 `taskDurationMs`/`scriptDurationMs`/`layoutDurationMs`/`recalcStyleDurationMs`/`layoutCount`/`recalcStyleCount`/`nodes`/`jsEventListeners`/`documents`/`jsHeapUsedSize`/`jsHeapTotalSize`；不重载页面、不录制 trace |

## 环境模拟

| 工具 | 参数 | 说明 |
|---|---|---|
| `emulate` | `pageId`, `viewport?` (`宽x高`), `theme?`, `density?`, `colorScheme?`, `reducedMotion?` | 修改当前页视口与外观（**整组替换**：只传本次要的字段，未传的会被清除并回退到首次 override 前）；`theme` 会同步切换主题样式表，并把传入的 `theme`/`density` 记为该页的显式 override（导航后回放）；应用后回读校验实际主题/密度，失败报 `PAGE_ACTION_FAILED` 并回滚，`overrides` 仅在成功后提交。返回的 `appearance` 是现读的 observed 状态。移动端 `density:"compact"` 报 `INVALID_ARGUMENT`。electron launch 改窗口内容尺寸（以返回值为准），attach/browser 用 CDP 模拟视口 |
| `resize_page` | `pageId`, `width`, `height` | 只改视口宽高；electron launch 改窗口内容尺寸 |

## 常见错误码

- `PAGE_NOT_FOUND`：pageId 不存在，先 `list_pages` / `new_page`。
- `STALE_UID`：uid 过期、来自旧快照或元素已移除；重新 `take_snapshot`（uid 形如 `1_12`，新快照会换代次）。
- `PAGE_CLOSED`：目标页面已关闭或连接已断开；`wait_for` 等待期间页面关闭也会报此码。
- `PAGE_ACTION_FAILED`：页面动作或外观应用/校验失败（如主题样式表未加载或回读外观与期望不一致，失败时会尽力回滚）。
- `PATH_NOT_ALLOWED`：`take_screenshot` 的 `filePath` 不在允许的写入根目录内。
- `SELECTION_AMBIGUOUS`：selector 或语义定位命中多个元素，收窄或改用 uid/blockId。
- `ELEMENT_NOT_FOUND`：selector / 语义定位 / snapshot 根找不到元素。
- `READY_TIMEOUT`：思源前端在超时时间内未就绪。
- `WAIT_TIMEOUT`：`wait_for` 超时。
- `CONSOLE_MESSAGE_NOT_FOUND` / `NETWORK_REQUEST_NOT_FOUND`：详情工具收到未知或已被清空的 id；重新调用对应列表工具获取当前保留的 id。
- `BROWSER_LAUNCH_FAILED`：Chrome 启动失败（检查安装与 `SIYUAN_DEVTOOLS_BROWSER_CHANNEL`）。
- `SIYUAN_SERVER_UNAVAILABLE`：browser 模式无法连接或拉起思源内核（显式 `url`/`SIYUAN_PORT` 不可达，或拉起桌面端后仍无法访问前端服务）。
- `ELECTRON_NOT_FOUND`：找不到思源桌面可执行文件；安装桌面端或设置 `SIYUAN_DEVTOOLS_ELECTRON_PATH`。
- `ELECTRON_ATTACH_REQUIRED`：已有桌面客户端在运行，但 `DevToolsActivePort` 缺失或指向失效端点；关闭它后让 MCP 启动、显式配置 `--electron-cdp-url`/`--electron-port`，或改用 `target:"browser"`。
- `ELECTRON_ATTACH_FAILED` / `ELECTRON_INVALID_ENDPOINT`：显式 CDP 地址连接失败或配置不合法（只接受 loopback 的 http/https）。
- `ELECTRON_DEBUG_PORT_UNAVAILABLE`：MCP launch 后未能从 `DevToolsActivePort` 读取并校验到可用的远程调试端口。
- `ELECTRON_LAUNCH_FAILED`：桌面端启动失败或未出现主窗口。
- `INVALID_ARGUMENT` / `INVALID_TARGET` / `INVALID_VIEWPORT` / `INVALID_URL`：参数问题（含移动端 `density=compact`）。
- `CANCELLED`：请求被取消（`AbortSignal`）；底层已经开始的动作会继续占住队列直到结束。

## electron 环境变量

- `SIYUAN_DEVTOOLS_TARGET`：默认目标，`electron`（默认）或 `browser`。
- `SIYUAN_DEVTOOLS_ELECTRON_PATH`：桌面端可执行文件路径。
- `SIYUAN_DEVTOOLS_ELECTRON_CDP_URL` / `SIYUAN_DEVTOOLS_ELECTRON_PORT`：显式 attach 地址/端口；未配置时默认读取 Electron userData 下的 `SiYuan-Electron/DevToolsActivePort` 并通过 `/json/version` 校验后连接。
- `SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE`：launch 或 browser 自动拉起桌面端时使用的工作空间路径（优先用 `new_page(workspace)`）；不配置则读取 `~/.config/siyuan/workspace.json` 中最后存在的默认思源工作空间，保留其主题与插件配置，不自动创建临时工作空间。

## browser 环境变量

- `SIYUAN_PORT`：思源端口，默认 `6806`；显式设置后不可达时报 `SIYUAN_SERVER_UNAVAILABLE`，不会自动拉起桌面端。
- `SIYUAN_DEVTOOLS_HEADED`：默认有头显示 Chrome 窗口；设为 `0` / `false` / `no` 时使用 headless。
- `SIYUAN_DEVTOOLS_BROWSER_CHANNEL`：Chrome channel，默认 `chrome`（可用 `msedge` 等）。
- `SIYUAN_DEVTOOLS_ALLOW_INSECURE`：设为 `1` 允许非 loopback 的明文 HTTP URL。
- `SIYUAN_DEVTOOLS_ALLOW_UNRESTRICTED_PATHS`：设为 `1` 允许 `take_screenshot` 的 `filePath` 写入任意路径。
- `SIYUAN_DEVTOOLS_FILESYSTEM_ROOT`：追加允许 `take_screenshot` 写入的根目录。