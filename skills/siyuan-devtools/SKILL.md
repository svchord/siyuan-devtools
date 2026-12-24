---
name: siyuan-devtools
description: 通过 MCP 在真实思源前端（默认桌面客户端 Electron，也可 Chrome 浏览器）里读取渲染事实、驱动交互并截图。当需要确认思源主题/插件改动实际长什么样、某个元素的颜色/尺寸/间距/主题令牌是多少、明暗与移动端下的表现、或排查前端页面报错时使用。
---

# siyuan-devtools

面向 agent 的思源前端 MCP 工具：默认连接/启动真实思源桌面端（Electron），也可 `target:"browser"` 用 Chrome 打开思源前端；按 `uid`、CSS `selector` 或思源语义定位交互、读样式、执行脚本与截图。工具面参考 Chrome DevTools MCP（有意差异见硬规则与 `references/tools.md`）。

## 基本流程

1. `list_pages` 查看已有页面；没有就用 `new_page` 创建。默认 `target:"electron"` + `frontend:"app"`：连接/启动桌面端并采纳主窗口。要 Chrome 打开思源前端传 `target:"browser"`：默认 `frontend:"desktop"`（1600x1000），移动端传 `target:"browser", frontend:"mobile"`（390x844 + iPhone 13 触摸/DPR/UA）。browser 默认有头 Chrome；本地内核未运行时自动拉起思源桌面端，显式 `url` 或 `SIYUAN_PORT` 指向的实例不自动拉起。隔离 cookie/storage 只能在 browser 模式传 `isolatedContext`。
   页面级工具的 `pageId` 可省略（默认用 `select_page` 选中的当前页）；`select_page` / `close_page` 必须显式给 `pageId`。
2. 先 `take_snapshot` 拿可交互元素、`uid`（`[uid=1_12]`）和思源属性令牌（`blockId="..." dataType="..." dataSubtype="..."`）；元素多时用 `selector` 只抓子树。默认 `mode:"dom"` 直接输出这些属性供语义定位；需原生无障碍角色/名称时传 `mode:"accessibility"`。
3. 用 `uid`、唯一 `selector` 或语义定位调交互工具。`fill` 直接设值；测 Protyle 逐键输入先 `click` 编辑区再调无目标的 `type_text`；`upload_file` 支持 input[type=file] 与 filechooser。动作后自动短等落定，`includeSnapshot:true` 附新快照，有事件时带 `navigation` / `openedPages` / `dialogs` / `consoleErrors`。
   - **Dialog（仅 CDP 弹窗）**：动作内按 `dialogPolicy`（默认 dismiss）处理；动作外保持 `pending` 不自动取消，用 `list_dialogs` + `handle_dialog` 处理；遗留 pending 会让访问页面 JS/DOM 的工具报 `DIALOG_OPEN`。**Electron 原生 `alert/confirm/prompt` 走主进程同步原生窗口，不发 CDP `dialog` 事件且会卡调试端口，MCP 无法接管，需用户在桌面关闭；思源 `.b3-dialog` DOM 弹窗可正常 click。**
4. 读样式优先 `get_css_styles`；`includeMatchedRules`/`includeInherited` 给来源/行号与声明（规则由高到低分页，`resolved` 是该声明自己的 `var()` 解析值，不输出近似 `active`），最终生效值看顶层 `computed`。复杂数据用 `evaluate_script`。
5. 截图用 `take_screenshot`：传 `filePath` 只回路径/字节数；不传时小图回 image content，>2 MB 自动存临时文件回 `autoSaved:true` 路径。
6. `emulate` 整组替换 `viewport`/`theme`/`density`/`colorScheme`/`reducedMotion`：主题换表成功后写属性，density 同步内存配置（不写工作区文件）；回读交叉校验 DOM 属性与内存配置，失败回滚，overrides 成功后提交。切换 desktop/mobile 前端用 `new_page(target:"browser", frontend:...)`。
7. 报错用 `list_console_messages` + `get_console_message`；网络用 `list_network_requests` + `get_network_request`；性能用 `get_performance_metrics`（不录 trace）。`wait_for` 默认（`visible:false`）匹配隐藏文本，`visible:true` 才要求可见，支持跨内联标签与跨 frame、大小写敏感匹配，成功后不自动附快照。

## 硬规则

- 桌面端 attach：显式 `--electron-cdp-url`/`--electron-port` 优先；默认读取 `DevToolsActivePort` 并用 `/json/version` 校验后连接。MCP launch 用 `--remote-debugging-port=0` 并读实际端口；运行中客户端无有效端口报 `ELECTRON_ATTACH_REQUIRED`：关闭后让 MCP 启动、显式指定端点或改用 `target:"browser"`；不要反复重试 launch。
- electron launch 默认读取 `~/.config/siyuan/workspace.json` 复用上次默认工作空间（保留主题、外观和插件配置，不建临时工作空间）；隔离测试传 `new_page(workspace)` 或 `SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE`，不要用真实工作空间做破坏性测试。
- `target:"electron"` 只支持 `frontend:"app"`（拒绝 `url`/`device`/`isolatedContext`）；`desktop`/`mobile` 未指定 target 自动走 browser。
- electron launch 的 `resize_page` / `emulate(viewport)` 改桌面窗口内容尺寸（受最小尺寸限制，以返回为准）；attach 用 CDP 模拟视口。
- browser 默认有头并开启 CDP focus emulation；`take_screenshot` 走 CDP 截图不重置设备模拟。默认 URL 内核不可达自动拉起桌面端，显式 `url` 或 `SIYUAN_PORT` 不可达报 `SIYUAN_SERVER_UNAVAILABLE`。
- `uid` 形如 `1_12`：**同一页面**每次 `take_snapshot` 换新代次，该页旧 uid（以及导航后、元素移除后的 uid）报 `STALE_UID`；其他页面的快照不影响本页 uid（严格代次为本项目有意约定，比上游后端节点复用 uid 更严格）。`accessibility` 快照中静态文本行无 uid。
- `take_screenshot(filePath)` 与 `upload_file(files)` 路径限制在 server cwd、系统临时目录或 `--filesystem-root` 下（`--allow-unrestricted-paths` 放开）；越界报 `PATH_NOT_ALLOWED`，上传文件不存在报 `FILE_NOT_FOUND`。
- `list_pages` 的 `theme`/`density` 是交叉校验后的 observed（DOM 属性与内存配置不一致时为 `null`）；`overrides` 是请求的 override 集合。`emulate` 整组替换，没传字段回退首次 override 前状态。
- `selector` 或语义定位必须唯一命中，否则报 `SELECTION_AMBIGUOUS`；优先从 DOM 快照文本拿 `blockId` 再组合 `dataType`/`dataSubtype` 收窄。
- 思源明暗由 `data-theme-mode` 和主题样式表共同决定；用 `emulate(theme)` 或 `new_page(theme)`，不要手改属性。
- 移动端没有 `compact` 密度；`new_page(frontend:"mobile", density:"compact")` 与 mobile 页 `emulate(density:"compact")` 报 `INVALID_ARGUMENT`。
- `evaluate_script` 是任意 JS，语法编译与执行都在页面侧（语法错 `INVALID_SCRIPT`）；只读需求优先 `get_css_styles` / `take_snapshot`。
- 工具失败返回 `isError:true` + `{code,message}` JSON，按 `code` 分支（`STALE_UID`、`SELECTION_AMBIGUOUS`、`PAGE_NOT_FOUND`、`PAGE_ACTION_FAILED`、`DIALOG_OPEN`、`DIALOG_NOT_FOUND`、`ELECTRON_ATTACH_REQUIRED` 等）。对象结果同时给 `structuredContent`（`take_snapshot` 的 `structuredContent` 只有 `{pageId,mode,count,truncated}`，CLI `--output-format json` 会补 `text`）。
- Electron attach 下不同 daemon 会话共享真实客户端与工作空间。
- 与 `vite-plugin-siyuan` 联调：先 `new_page` 确保思源客户端/内核已运行，再跑 `pnpm dev` 或 `vite build --watch`。
- 测试/验收结束后不要主动退出可调试客户端（不点退出、不杀进程）：electron launch 客户端在 MCP 会话期间保持运行方便后续复用；`close_page` 只关闭 browser 标签（不能关最后一个）或解除 electron 跟踪（不关桌面窗口，解跟踪前清理 pending 弹窗）。真正回收在 MCP 退出或 `sdc stop`。

## 资料

- `references/tools.md`：全部工具参数、返回形状与错误码。
- `references/workflows.md`：常见验收流程（主题/令牌、桌面移动端对比、脚本、联调）。
