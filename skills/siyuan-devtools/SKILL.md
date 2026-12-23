---
name: siyuan-devtools
description: 通过 MCP 在真实思源前端（默认桌面客户端 Electron，也可 Chrome 浏览器）里读取渲染事实、驱动交互并截图。当需要确认思源主题/插件改动实际长什么样、某个元素的颜色/尺寸/间距/主题令牌是多少、明暗与移动端下的表现、或排查前端页面报错时使用。
---

# siyuan-devtools

面向 agent 的思源前端 MCP 工具：默认连接/启动真实思源桌面客户端（Electron），按 `uid`、CSS 选择器或思源语义定位做交互、读样式、执行脚本与截图；需要 Chrome 浏览器前端（desktop/mobile 对比、设备模拟）时显式传 `target:"browser"`。工具面参考 Chrome DevTools MCP，保持细粒度、小参数。

## 基本流程

1. `list_pages` 查看已有页面；没有就用 `new_page` 创建。默认 `target:"electron"` + `frontend:"app"`：连接/启动桌面端并采纳主窗口。要 Chrome 打开思源前端时传 `target:"browser"`：默认 `frontend:"desktop"`（1600x1000），移动端传 `target:"browser", frontend:"mobile"`（390x844 + iPhone 13 触摸/DPR/UA）。browser 默认有头显示 Chrome 窗口；本地内核未运行时自动拉起思源桌面端，显式 `url` 或 `SIYUAN_PORT` 指向的运行实例不自动拉起。需要干净 cookie/storage 时只能在 browser 模式传 `isolatedContext`。
   页面级工具的 `pageId` 可省略（默认用 `select_page` 选中的页面）；`select_page` / `close_page` 必须显式给 `pageId`。
2. 先 `take_snapshot` 拿到可交互元素和 `uid`（`[uid=1_12]`）；元素多时用 `selector` 只抓子树。默认 `mode:"dom"` 保留思源属性；需浏览器无障碍角色/名称时传 `mode:"accessibility"`。
3. 用 `uid`、唯一 `selector` 或思源语义定位（`blockId` 对应 `data-node-id`，可配 `dataType`/`dataSubtype`）调用 `click` / `hover` / `fill` / `press_key` / `drag`。动作后自动做短暂 DOM 稳定等待（`includeSnapshot:true` 时再视觉落定并附新快照）；有事件时结果附带 `navigation` / `openedPages` / `dialogs` / `consoleErrors`。原生 dialog（alert/confirm/prompt/beforeunload）默认 dismiss，可用 `dialogPolicy:"accept"` 与 `promptText` 控制；动作外的延迟弹窗会记录到 `list_dialogs`。popup/`window.open` 新页面会自动注册。
4. 读事实优先 `get_css_styles`（computed、inline、盒模型、自定义属性、`::before`/`::after`；传 `pseudo` 时 box/visible 属于伪元素，inline 属于宿主）；传 `includeMatchedRules` / `includeInherited` 可看 CSS 文件来源、行号、声明是否 `active` 与变量解析后的值（分页，默认过滤 UA 规则）；更复杂的数据用 `evaluate_script`。
5. 视觉证据用 `take_screenshot`。大图或批量截图传 `filePath`，只返回路径和字节数，避免 base64 占满上下文；不传则返回 image content，但超过约 2 MB 会自动保存到临时文件并返回 `autoSaved:true` 与路径。
6. `emulate` 切换 `viewport`、思源 `theme`（light/dark）、`density`（default/compact）、`colorScheme`、`reducedMotion`。应用后会回读校验实际主题/密度，失败报 `PAGE_ACTION_FAILED` 并回滚，overrides 只在成功时提交。desktop ↔ mobile 前端切换请用 `new_page(target:"browser", frontend:...)` 新开页面。
7. 页面报错用 `list_console_messages` + `get_console_message`；网络请求用 `list_network_requests` + `get_network_request`（失败过滤、头、响应体预览或 `filePath`）；原生弹窗记录用 `list_dialogs`；性能摘要用 `get_performance_metrics`（Navigation/Paint/LCP、资源、JS 堆与 CDP 累计任务/布局耗时，不录制 trace）。自动发现的新页面不抢占当前选中页。

## 硬规则

- 桌面端 attach：显式 `--electron-cdp-url`/`--electron-port` 优先；默认必须读取 `DevToolsActivePort` 并用 `/json/version` 校验后连接。MCP launch 用 `--remote-debugging-port=0`，启动后必须从 `DevToolsActivePort` 读取实际端口（读不到报 `ELECTRON_DEBUG_PORT_UNAVAILABLE`）；运行中客户端无有效端口报 `ELECTRON_ATTACH_REQUIRED`：关闭后让 MCP 启动、显式指定端点，或改用 `target:"browser"`；不要反复重试 launch。
- electron launch 模式默认读取 `~/.config/siyuan/workspace.json`，复用最后存在的默认思源工作空间（保留主题、外观和个人插件配置，不自动创建临时工作空间）；要隔离测试可传 `new_page(workspace)` 或设置 `SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE`，注意不要用真实工作空间做破坏性测试。
- `target:"electron"` 只支持 `frontend:"app"`，不接受 `url` / `device` / `isolatedContext`。`frontend:"desktop"` / `"mobile"` 未显式指定 target 时自动走 browser。
- electron launch 的 `resize_page` / `emulate(viewport)` 调整的是桌面窗口内容尺寸（受窗口最小尺寸限制，以返回值为准）；attach 模式用 CDP 模拟视口。
- browser 模式默认有头显示 Chrome（`SIYUAN_DEVTOOLS_HEADED=0` 切回 headless）并开启 CDP focus emulation，避免页面在后台时 rAF/动画被节流；默认 URL 的思源内核不可达时会自动拉起桌面客户端，显式 `url` 或 `SIYUAN_PORT` 不可达时报 `SIYUAN_SERVER_UNAVAILABLE` 而不另起客户端。`take_screenshot` 走 CDP 截图，不会重置移动端设备模拟。
- `uid` 形如 `1_12`（快照代次_序号）；DOM 与 Accessibility 快照共用严格代次：每次 `take_snapshot` 换新代次，旧 uid 以及导航后、元素被移除后的 uid 都会报 `STALE_UID`，重新快照即可。accessibility 快照中静态文本行无 uid，shadow DOM 元素无 CSS selector。
- `take_screenshot(filePath)` 只能写 server cwd、系统临时目录或 `--filesystem-root` 下的路径（`--allow-unrestricted-paths` 可放开）；越界报 `PATH_NOT_ALLOWED`。
- `list_pages` 的 `theme`/`density` 是现读 observed；`overrides` 是完整 emulation override 集合（requested）。`emulate` 是整组替换：没传的字段会被清除并回退。
- `selector` 或语义定位必须唯一命中，否则报 `SELECTION_AMBIGUOUS`；语义定位用 `blockId`（`data-node-id`）加 `dataType`/`dataSubtype` 收窄，优先用快照 `uid`。
- 思源明暗主题由 `data-theme-mode` **和主题样式表**共同决定；只改属性无效。用 `emulate(theme)` 或 `new_page(theme)`，不要手改属性。
- 移动端没有 `compact` 密度；`new_page(frontend:"mobile", density:"compact")` 与 `emulate(density:"compact")` 都会报 `INVALID_ARGUMENT`。
- `evaluate_script` 是任意 JS（可改 DOM、发请求），属高风险；只读需求优先 `get_css_styles` / `take_snapshot`。
- 工具失败返回 `isError:true`，正文是 `{code,message}` JSON；按 `code` 分支处理（如 `STALE_UID`、`SELECTION_AMBIGUOUS`、`PAGE_NOT_FOUND`、`PAGE_ACTION_FAILED`、`ELECTRON_ATTACH_REQUIRED`）。对象结果同时通过 MCP `structuredContent` 返回；CLI `--output-format json` 直接输出该对象。
- Electron attach 模式下不同 daemon 会话共享真实客户端与工作空间，窗口/数据互通。
- 与 `vite-plugin-siyuan` 联调：先 `new_page` 确保思源客户端/内核已运行，再跑 `pnpm dev` 或 `vite build --watch`；watch 期间保持客户端和 daemon 存活。
- 测试/验收结束后不要主动关闭可调试客户端（不要点「退出应用」或杀进程）：electron launch 的客户端在 MCP 会话期间保持运行，方便用户查看和后续轮次复用同一页面；`close_page` 只是关闭/解除跟踪单个页面（browser 页面不能关最后一个；electron 只解除 MCP 跟踪、不关闭桌面窗口）。真正回收发生在 MCP 退出或 `sdc stop`：只关闭本次 launch 拉起的客户端/页面，不影响 attach 的用户客户端。

## 资料

- `references/tools.md`：全部工具的参数与返回形状。
- `references/workflows.md`：常见验收流程（主题/令牌检查、桌面移动端对比、控制台排查、脚本模板、与 vite-plugin-siyuan 联调）。