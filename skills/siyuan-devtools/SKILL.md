---
name: siyuan-devtools
description: 通过 MCP 在真实思源前端（桌面客户端 Electron、Chrome 浏览器或隔离沙盒内核）里读取渲染事实、驱动交互并截图，支持多 agent 沙盒并发验收。当需要确认思源主题/插件改动实际长什么样、某个元素的颜色/尺寸/间距/主题令牌是多少、明暗与移动端下的表现、或排查前端页面报错时使用。
---

# siyuan-devtools

面向 agent 的思源前端 MCP 工具：用 `launch_client` 连接/启动桌面端（Electron），或用 `target:"browser"` 以 Chrome 打开思源前端/沙盒内核；按 `uid`、selector 或语义定位交互、读样式、执行脚本与截图。参考 Chrome DevTools MCP（有意差异见硬规则与 `references/tools.md`）。

## 基本流程

1. 桌面端用 `launch_client` 返回的 `page.pageId` 操作主窗口，`kernelUrl` 为内核地址。沙盒先调 `sandbox_start`，再用 `new_page({target:"browser",url:frontendUrl})`。`new_page` 不启动内核，普通会话默认连接已有 Electron。Chrome 默认 desktop 1600×1000，mobile 390×844 并模拟 iPhone 13。`isolatedContext` 仅隔离浏览器 Cookie 和存储。多个内核并存时显式给 URL，沙盒全停后不能靠省略 URL 打开主环境。
   页面级工具 `pageId` 可省略（默认 `select_page` 选中页）；`select_page`/`close_page` 必须显式给 `pageId`；多 agent 必须显式传 `pageId`。
2. 先 `take_snapshot` 拿可交互元素、`uid`（`[uid=1_12]`）和思源属性令牌（`blockId`/`dataType`/`dataSubtype`）；元素多时用 `selector` 只抓子树。默认 `mode:"dom"` 输出这些属性；需原生无障碍角色/名称时传 `mode:"accessibility"`。
3. 用 `uid`、唯一 `selector` 或语义定位调交互工具。`fill` 直接设值；测 Protyle 逐键输入先 `click` 编辑区再调无目标的 `type_text`；`upload_file` 支持 input 与 filechooser。动作后短等落定，`includeSnapshot:true` 附新快照。
   - **Dialog（仅 CDP 弹窗）**：动作内按 `dialogPolicy`（默认 dismiss）处理；动作外保持 `pending`，可从 `list_pages` 读 `pendingDialogId`，用 `list_dialogs` 和 `handle_dialog` 处理，遗留 pending 报 `DIALOG_OPEN`。**Electron 原生 `alert/confirm/prompt` 走主进程同步窗口、卡调试端口且 MCP 无法接管；思源 `.b3-dialog` DOM 弹窗可正常 click。**
4. 读样式优先 `get_css_styles`；`includeMatchedRules`/`includeInherited` 给来源/行号与声明（`resolved` 是该声明自己的 `var()` 解析值，不输出 `active`），最终生效值看顶层 `computed`。复杂数据用 `evaluate_script`。
5. 截图用 `take_screenshot`：传 `filePath` 只回路径/字节数；不传时小图回 image content，>2 MB 自动存临时文件回 `autoSaved:true` 路径。
6. `emulate` 整组替换 `viewport`/`theme`/`density`/`colorScheme`/`reducedMotion`（只改本页内存与样式表，不写工作区配置）：成功提交 overrides，在导航与外部整页刷新（如内核 `reloadui`）后自动回放（`uid` 仍需重取）。换前端用 `new_page(target:"browser", frontend:...)`。
7. 报错用 `list_console_messages`+`get_console_message`；网络用 `list_network_requests`+`get_network_request`；性能用 `get_performance_metrics`（不录 trace）。`wait_for` 默认（`visible:false`）含隐藏文本，`visible:true` 才要求可见。

## 硬规则

- 桌面端只由 `launch_client` 启动（`--remote-debugging-port=0` 读 `DevToolsActivePort`）；attach 显式 `--electron-cdp-url`/`--electron-port` 优先，默认读 `DevToolsActivePort` 校验。运行中客户端无有效调试端口报 `ELECTRON_ATTACH_REQUIRED`（关闭后用 `launch_client` 或指定端点）；客户端未运行调 `new_page(electron)` 报 `CLIENT_NOT_RUNNING`。
- `launch_client` 和 Electron `new_page` 都会核实指定的 `workspace`，工具参数优先于服务配置。不符报 `WORKSPACE_MISMATCH`，无法核实报 `WORKSPACE_UNVERIFIED`。未指定时启动默认读 `~/.config/siyuan/workspace.json` 中最后存在的工作空间。
- `target:"electron"` 只支持 `frontend:"app"`（拒绝 `url`/`device`/`isolatedContext`）；`target:"browser"` 拒绝 `workspace`；`desktop`/`mobile` 未指定 target 自动走 browser。
- electron launch 的 `resize_page`/`emulate(viewport)` 改窗口内容尺寸（以返回为准）；attach 用 CDP 模拟视口。
- browser 默认有头并开 CDP focus emulation；`take_screenshot` 走 CDP 不重置模拟。目标内核/URL 不可达报 `SIYUAN_SERVER_UNAVAILABLE`（不自动拉桌面端）。
- `uid` 形如 `1_12`：同页新快照/导航/元素移除使旧 `uid` 报 `STALE_UID`（其他页不受影响）；只用本会话返回的 `uid`。
- `take_screenshot(filePath)` 与 `upload_file(files)` 路径限制在 server cwd、系统临时目录或 `--filesystem-root` 下（`--allow-unrestricted-paths` 放开）；越界报 `PATH_NOT_ALLOWED`。
- `selector` 或语义定位必须唯一命中（否则 `SELECTION_AMBIGUOUS`）；优先用 `blockId` 组合 `dataType`/`dataSubtype` 收窄。
- 思源明暗由 `data-theme-mode` 和主题样式表共同决定；用 `emulate(theme)` 或 `new_page(theme)`，不要手改属性。
- 移动端不支持 `compact`；mobile 页设 `density:"compact"` 报 `INVALID_ARGUMENT`。
- `evaluate_script` 是任意 JS（语法错 `INVALID_SCRIPT`）；只读优先 `get_css_styles`/`take_snapshot`。
- 失败返回 `isError:true`+`{code,message}`，按 `code` 分支（如 `STALE_UID`、`CLIENT_NOT_RUNNING`、`SIYUAN_SERVER_UNAVAILABLE`、`WORKSPACE_MISMATCH`、`SANDBOX_START_FAILED`）；对象结果同时给 `structuredContent`。
- Electron attach 与不同 daemon session 可能共享同一客户端与内核；多 agent 不要并发直连同一桌面端或同一内核写配置。
- 单环境 `vite-plugin-siyuan` 联调：先 `launch_client`（或 `sandbox_start`）确保内核运行，再自己在 shell 后台跑 `vite build --watch`；`new_page` 不会拉起内核。
- **多 agent 并发沙盒**：各自 worktree 调 `sandbox_start` → 自己在 shell 后台跑返回的 `watchCommand`（读输出等 `会话就绪`，首轮不打 `build #1 ready`）→ `new_page({target:"browser", url:frontendUrl})`，显式传自己的 `pageId`；先停 watch 再 `sandbox_stop`。worker 建议在启动服务时加 `--sandbox-only`，白名单去掉 `launch_client` 仍可能连接桌面。默认附件为空，`linkAssets:true` 和 `linkDirs` 会写回源目录。只需要外观时选 `minimal:true`。收到 `cleanupPending:true` 时用原 ID 重试。合并后由主 agent 串行验收桌面端。完整流程见 `references/workflows.md`。
- 不主动退出用户桌面客户端（不点退出、不杀进程）：`close_page` 对 browser 关标签（不能关最后一个）、对 electron 只解除跟踪；回收在 MCP 退出、`sdc stop` 或 `sandbox_stop`。

## 资料

- `references/tools.md`：全部工具参数、返回形状与错误码。
- `references/workflows.md`：常见验收流程（主题/令牌、桌面移动端对比、脚本、联调、多 agent 沙盒并发）。
