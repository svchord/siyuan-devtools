---
name: siyuan-devtools
description: 通过 MCP 在真实思源前端（桌面客户端 Electron、Chrome 浏览器或隔离沙盒内核）里读取渲染事实、驱动交互并截图，支持多 agent 沙盒并发验收。当需要确认思源主题/插件改动实际长什么样、某个元素的颜色/尺寸/间距/主题令牌是多少、明暗与移动端下的表现、或排查前端页面报错时使用。
---

# siyuan-devtools

思源前端 MCP 工具：`launch_client` 连桌面端（Electron）或 `target:"browser"` 用 Chrome 打开前端/沙盒内核；按 `uid`/selector/语义交互、读样式、脚本、截图与动效/性能诊断（差异见 `references/tools.md`）。

## 基本流程

1. 桌面端用 `launch_client` 的 `page.pageId`（`kernelUrl` 为内核地址）；沙盒先 `sandbox_start` 再 `new_page({target:"browser",url:frontendUrl})`。`new_page` 不启动内核，默认连已有 Electron。Chrome desktop 1600×1000、mobile 390×844（iPhone 13）。`isolatedContext` 只隔离 Cookie/storage；多内核显式给 URL。
   页面工具 `pageId` 可省略（默认选中页）；`select_page`/`close_page` 必填 `pageId`；多 agent 必须显式传 `pageId`。
2. 先 `take_snapshot` 拿 `uid`（`[uid=1_12]`）与 `blockId`/`dataType`/`dataSubtype`；多时传 `selector` 抓子树；无障碍角色/名称用 `mode:"accessibility"`。
3. 交互支持 `uid`/唯一 `selector`/语义。`fill` 设值；Protyle 逐键输入先 `click` 再调无目标 `type_text`；`upload_file` 支持 input/filechooser。动作后短等落定，`includeSnapshot:true` 附新快照。
   - **Dialog（仅 CDP）**：动作内按 `dialogPolicy`（默认 dismiss）处理，动作外保持 `pending`（`list_pages` 可见），用 `list_dialogs`/`handle_dialog` 处理，遗留报 `DIALOG_OPEN`。**Electron 原生弹窗卡调试端口 MCP 无法接管；思源 `.b3-dialog` DOM 弹窗可 click。**
4. 样式用 `get_css_styles`：规则给来源/声明（`resolved` 是该声明自己的 `var()` 值，无 `active`），生效值看 `computed`；复杂数据用 `evaluate_script`。
5. `take_screenshot`（等 settle）：传 `filePath` 回路径；不传时小图回 image content，>2 MB 回 `autoSaved:true` 临时文件路径。
6. `emulate` 整组替换 `viewport`/`theme`/`density`/`colorScheme`/`reducedMotion`/`cpuThrottlingRate`（>=1，1 或省略重置，不写工作区）：成功后导航/刷新自动回放（`uid` 重取）。换前端用 `new_page(target:"browser", frontend:...)`。
7. 报错 `list_console_messages`/`get_console_message`；网络 `list_network_requests`/`get_network_request`；轻量指标 `get_performance_metrics`（不录 trace）。`wait_for` 默认含隐藏文本，`visible:true` 要求可见。
8. 动效/性能深查：
   - 即时裁剪用 `get_visibility_diagnostics`（不 settle/滚动）；中途短暂裁剪/遮挡用 `render_start_recording(targets, include)` → `click`/`hover` → `render_stop_recording`/`get_render_frame`（只读历史非实时 DOM，`timeMs` 为相对起点 ms；`maxDuration` 默认 15s 到时冻结）。stop 回摘要与样本 `.json.gz` 路径；短暂遮挡需在 `include` 显式加 `occlusion` 才会在 stop 直接给 `type:"occlusion"` 区间（`peakMs` 用 `get_render_frame` 查 `targets[0].sample.occlusion`）。视觉帧 `screenshots` 需 opt-in（独立 JPEG，与样本不一一对应），普通采样不开屏幕采集。
   - 原生 MP4 用 `screencast_start`/`screencast_stop`（无声音，`.mp4`；`browserWindow` 仅显式开启且 `--sandbox-only` 禁用；不支持报 `SCREENCAST_UNSUPPORTED` 改用 `screenshots` 视觉帧，二者独立）。
   - Trace 用 `performance_start_trace`（默认不刷新不停；`reload:true` 刷新；省略路径写受管 `.json.gz`）/`performance_stop_trace` + `performance_analyze_insight`（须上次 `summary.insightSets` 真实 `id`/`insights[].name`）/`performance_analyze_custom_track`（自定义轨，非 Main/Frames）。trace `bounds`/`ts`/`min`/`max` 为绝对 µs，另给相对 ms；浏览器级会话同浏览器只许一个录制者（冲突 `TRACE_CONFLICT`）。
   - 动画用 `list_animations`/`control_animations`（WAAPI 暂停/恢复、`seek` 配 `timeMs`、`setPlaybackRate` 配 `playbackRate`，需目标或 `all:true`，不管任意 JS rAF；用后恢复 1 倍速并 `resume`）。裁剪/遮挡/帧间隔/跃变是证据非因果定论。

## 硬规则

- 桌面端只由 `launch_client` 启动；attach 显式 `--electron-cdp-url`/`--electron-port` 优先，默认读 `DevToolsActivePort`。无有效调试端口报 `ELECTRON_ATTACH_REQUIRED`；未运行调 `new_page(electron)` 报 `CLIENT_NOT_RUNNING`。
- `launch_client` 和 Electron `new_page` 核实 `workspace`（参数优先）：不符 `WORKSPACE_MISMATCH`，无法核实 `WORKSPACE_UNVERIFIED`；默认读 `~/.config/siyuan/workspace.json` 最后存在的工作空间。
- `target:"electron"` 只支持 `frontend:"app"`（拒绝 `url`/`device`/`isolatedContext`）；`target:"browser"` 拒绝 `workspace`；`desktop`/`mobile` 自动走 browser。URL 不可达报 `SIYUAN_SERVER_UNAVAILABLE`。
- electron launch 的 `resize_page`/`emulate(viewport)` 改窗口内容尺寸；attach 用 CDP 模拟视口。
- `uid` 形如 `1_12`：同页新快照/导航/元素移除使旧 `uid` 报 `STALE_UID`（其他页不受影响）；只用本会话 `uid`。
- 写盘/上传路径（`take_screenshot`/`screencast_start`/`performance_*_trace` 的 `filePath` 与 `upload_file(files)`）限 cwd、系统临时目录或 `--filesystem-root`（`--allow-unrestricted-paths` 放开），越界报 `PATH_NOT_ALLOWED`。
- `selector`/语义须唯一命中（否则 `SELECTION_AMBIGUOUS`）；`render_start_recording` 的 CSS/语义目标允许 0 命中稍后创建，但当前多义会拒绝。
- 明暗用 `emulate(theme)`/`new_page(theme)` 改，不手改 `data-theme-mode`；mobile 不支持 `compact`（`INVALID_ARGUMENT`）。
- `evaluate_script` 是任意 JS（语法错 `INVALID_SCRIPT`）；只读优先样式/快照。交互标记不记键值，录屏无声音、不上传外部服务。
- 失败为 `isError:true`+`{code,message}`（Zod 输入错为 SDK 参数错误文本），对象结果同时给 `structuredContent`。
- Electron attach 与不同 daemon session 可能共享客户端/内核；多 agent 勿并发直连写配置。`vite-plugin-siyuan` 联调先 `launch_client`（或 `sandbox_start`）再自己在 shell 跑 `vite build --watch`，`new_page` 不拉内核。
- **多 agent 沙盒**：各自 worktree 调 `sandbox_start` → 自己在 shell 跑 `watchCommand`（等 `会话就绪`，首轮不打 `build #1 ready`）→ `new_page` 并显式传自己 `pageId`；先停 watch 再 `sandbox_stop`。worker 建议 `--sandbox-only`（只去掉 `launch_client` 白名单仍可能连桌面）。`linkAssets:true`/`linkDirs` 写回源目录，只测外观用 `minimal:true`；`cleanupPending:true` 用原 ID 重试。合并后由主 agent 串行验收桌面。
- 不主动退出用户桌面（不点退出/杀进程）：`close_page` 对 browser 关标签（不能关最后一页）、对 electron 只解除跟踪；回收在 MCP 退出、`sdc stop` 或 `sandbox_stop`。

## 资料

- `references/tools.md`：全部工具参数、返回与错误码。
- `references/workflows.md`：验收流程（样式/主题、中途裁剪、Trace/CPU/动画、MP4、沙盒并发）。
