# 常见工作流

## 1. 检查某个元素的真实样式

1. 单环境先 `launch_client({})`，核对工作空间，使用返回的 `page.pageId`。若报 `ELECTRON_ATTACH_REQUIRED`，说明已有客户端缺少有效调试端口。保留客户端并说明后续实际使用的环境。
2. `take_snapshot`（可选 `selector` 只抓子树），或直接知道唯一选择器 / 思源语义定位。
3. `get_css_styles` 传 `selector`、uid 或思源语义字段（`blockId`/`dataType`/`dataSubtype`），按需加：
   - `computedProperties:["border-top-width","gap"]`
   - `customProperties:["--b3-theme-background","--b3-font-size"]`
   - `pseudo:"before"`（`computed`/`customProperties`/`box`/`visible` 读伪元素，`inline` 仍是宿主元素）
   - `includeMatchedRules:true`（看 CSS 来源文件、行号、声明 `value` 与每条声明自己的 `var()` 解析值 `resolved`；规则按特异性/匹配顺序由高到低分页，最终生效计算值以顶层 `computed` 为准，不输出近似 `active`），需要继承链加 `includeInherited:true`，用 `pageSize`/`pageIdx` 分页；默认过滤 user-agent 规则

例：检查菜单项颜色

```json
{"pageId":1,"selector":".b3-menu__item","computedProperties":["color","background-color"]}
{"pageId":1,"blockId":"20241201000000-abcdefg","dataType":"NodeParagraph","computedProperties":["color"]}
```

## 2. 对比桌面 / 移动端或明暗主题

- 桌面客户端验证真实桌面壳：先 `launch_client`（参数可为空 `{}`），直接使用它返回的 `page.pageId`（主窗口已设选中）；需要再调 `new_page`（`{"target":"electron"}`）也可，但必须桌面端已在运行，否则报 `CLIENT_NOT_RUNNING`。

- 需要浏览器前端（例如 desktop/mobile 对比）时显式传 `target:"browser"`：桌面前端 1600x1000；移动端自动使用 390x844 与 iPhone 13 设备参数：

```json
{"target":"browser","frontend":"desktop"}
{"target":"browser","frontend":"mobile"}
```

- 在同一页切换明暗 / 密度 / 视口：

```json
{"pageId":1,"theme":"dark","density":"compact"}
{"pageId":1,"viewport":"1280x720"}
```

`emulate(theme)` 会换主题样式表并等新表加载成功后再写 `data-theme-mode`；`density` 同步 `data-ui-density` 与内存 `appearance.compactMode`（不发 HTTP patch 写工作区配置）并触发 resize。回读交叉校验 DOM 属性与内存配置，不一致报 `PAGE_ACTION_FAILED` 并回滚，overrides 只在成功后提交。移动端不支持 `density:"compact"`，`new_page` 与 mobile 页 `emulate` 都会报 `INVALID_ARGUMENT`。

## 3. 悬停 / 点击后确认样式变化

1. 先读一次：`get_css_styles`；
2. `hover` 或 `click`（`includeSnapshot:true` 可直接拿新快照）；
3. 再 `get_css_styles` 读取同一目标；
4. 需要更复杂的时间序列或批量计算时，用 `evaluate_script` 一次返回 JSON。

`click` / `hover` / `fill` / `type_text` / `upload_file` / `press_key` / `drag` / `evaluate_script` 会在动作期间收集事件反馈：`navigation`、`openedPages`、`dialogs`（动作期间默认 dismiss，可传 `dialogPolicy:"accept"` + `promptText`）、`consoleErrors`（无则不返回）。`includeSnapshot:true` 附加新快照（该页旧 uid 随之失效）。`fill` 是直接设值，测 Protyle 输入链路用 `click` 聚焦后调 `type_text`；`upload_file` 支持 input[type=file] 和 filechooser 两种目标。

示例：悬停后读取颜色

```json
{"pageId":1,"selector":".b3-menu__item"}
{"pageId":1,"selector":".b3-menu__item"}
{"pageId":1,"selector":".b3-menu__item","computedProperties":["color","background-color"]}
```

## 4. 用脚本一次读取多个值

`evaluate_script` 的 `format:"function"`（默认）适合只读表达式：

```json
{"pageId":1,"function":"() => ({ title: document.title, w: innerWidth, nodes: document.querySelectorAll('*').length })"}
```

需要引用快照元素时传 `args`（uid 数组）：

```json
{"pageId":1,"function":"(el) => ({ text: el.textContent, rect: el.getBoundingClientRect().toJSON() })","args":["1_12"]}
```

脚本可异步；返回 JSON 可序列化值。`format:"script"` 是 async 脚本体，必须自己 `return`：

```json
{"pageId":1,"format":"script","function":"return document.querySelectorAll('.protyle-wysiwyg *').length"}
```

## 5. 排查前端报错

1. `new_page` / `navigate_page` 后执行操作；
2. 先看动作结果是否已经附带 `consoleErrors`；popup / Electron 新窗口会自动注册，可用动作返回的 `openedPages` 或 `list_pages` 找到 `pageId`；
3. `list_console_messages`（可加 `types:["error","warning"]`）看摘要和稳定 `id`，再用 `get_console_message` 按 `id` 读取完整文本、位置、参数摘要与堆栈；
4. 插件资源 404、主题 CSS 加载失败或思源 API 请求异常：`list_network_requests` 按 `resourceTypes` / `methods` / `onlyFailed` / `urlContains` 过滤，再用 `get_network_request` 看请求/响应头、POST 数据和响应体；超大响应体返回 `preview` 与 `filePath`；
5. 原生 JS 弹窗：在 browser/CDP 目标下，动作期间用 `dialogPolicy` 控制，动作外弹窗在 `list_dialogs` 为 `pending` 并用 `handle_dialog` 处理（处理后可消除 `DIALOG_OPEN`）；Electron 桌面壳的原生同步弹窗不走 CDP，需用户在桌面手动关闭（思源 `.b3-dialog` DOM 弹窗仍可直接 click）；
6. 页面卡顿/加载慢：先 `get_performance_metrics` 看 Navigation/Paint/LCP、资源传输体积、最慢资源与 CDP 累计任务/布局耗时；需要干净加载指标时先 `navigate_page(reload)` 再读取；
7. 需要详细堆栈/计算时用 `evaluate_script` / `get_css_styles`；需要 trace 级长任务、主线程耗时与 insight 证据时见下文「11. 性能卡顿、CPU 节流、动画慢放与 Trace 分析」。

## 6. 截图交付

- 只看图：`take_screenshot` 不传 `filePath`，返回 image content；超过约 2 MB 的大图会自动保存到 `os.tmpdir()/siyuan-devtools-artifacts` 并返回 `autoSaved:true` 与 `filePath`（不内联 base64）。
- 交付/批量：传 `filePath`，如 `{"pageId":1,"filePath":"shots/desktop-dark.png"}`，返回 `{filePath,bytes}`。
- 单元素：同时传 `uid` 或 `selector`，不要同时传 `fullPage:true`。

## 7. 与 vite-plugin-siyuan 联调

单个桌面内核预览用 `new_page({target:"browser",frontend:"desktop"})` 或 `mobile`。仅当自动发现的本机 HTTPS 地址返回 `ERR_CERT_AUTHORITY_INVALID` 时，工具才尝试同端口的 HTTP 预览。显式 url、--url、远程地址和沙盒不重试。

`vite-plugin-siyuan` 的 `vite build --watch`（项目里的 `pnpm dev`）需要思源内核已运行，它不负责启动客户端。

1. 先调用 `launch_client({})`，核对 `mode`、`workspaceDir` 和 `page.pageId`，再后台运行项目的 `pnpm dev`。首轮等“会话就绪”，后续等 build ready，由 watcher 自动刷新。桌面端直接在原主窗口验收。
2. watch 期间保持客户端和 MCP/daemon 存活：`launch_client` launch 的桌面端会随 MCP 退出（或 `sdc stop`）关闭，attach 的用户客户端不会被关闭。
3. 用 `take_snapshot` / `get_css_styles` / `take_screenshot` 验收构建结果；产物变化由插件向当前内核所有页面广播 `reloadUI` 触发整页刷新（本页 `theme`/`density` override 会自动回放，但 `uid` 失效需重新 `take_snapshot`）。
4. 验收结束后停止你自己的 watch 即可，**不要手动退出用户已有的可调试思源客户端**（不要点「退出应用」或杀进程）：保持其运行方便用户检查，也方便后续轮次用 `list_pages` 复用页面。`close_page` 只解除 electron 跟踪；需要释放 `launch_client` launch 的客户端时结束 MCP 会话或执行 `sdc stop`。

已有手动启动的普通思源客户端时内核也已就绪；若接着用 devtools 的 electron 模式检查界面，仍需按硬规则处理远程调试端口。

## 8. 思源语义定位与 Accessibility 快照

- 已知块 ID：直接用 `blockId`（匹配 `data-node-id`），如 `{"pageId":1,"blockId":"20241201000000-abcdefg"}`。
- 已知节点类型：用 `dataType`（如 `NodeHeading`）并可加 `dataSubtype`（如 `h2`）；命中多个时报 `SELECTION_AMBIGUOUS`，需再加 `blockId` 或改用唯一 `selector`。
- 需要浏览器原生角色/名称（通用网页、第三方插件 UI）时：`take_snapshot` 传 `mode:"accessibility"`，再使用返回的 uid 定位；思源业务属性（`data-node-id`/`data-type`）仍以默认 `mode:"dom"` 为准。
- 严格 UID 代次：同一页面每次 `take_snapshot` 使该页旧 uid 报 `STALE_UID`（其他页面的快照不影响本页 uid）。

## 9. 多 Agent 并发开发：worktree + 影子工作空间沙盒

为什么不能用同一个内核或同一个桌面客户端并发：思源内核会把 `setAppearance`（切外观）、`reloadPlugin`/启停、`setLocalStorageVal`（`window.siyuan.storage`）和 `reloadUI` 广播给**所有**连着该内核的页面；`isolatedContext` 只隔离浏览器原生 storage 隔不开它们。而 `vite-plugin-siyuan` 的 watch 重载就是内核广播整页刷新（`reloadUI`），且产物写死在安装目录。因此**每个并行子代理必须有自己的内核端口和自己的安装目录**。

### 子代理（Worker）流程

每个子代理单独启动 stdio MCP 服务并加 `--sandbox-only`。该开关禁止连接桌面端、可写共享目录和跨沙盒的显式 URL。仅移除 `launch_client` 仍可能通过 `new_page` 连接桌面端。服务用于可信开发环境，脚本、插件仍有各自的网络或宿主权限。

1. 在宿主分配的 `git worktree` 改代码（各 worktree 源码与依赖独立）。
2. 调 `sandbox_start({worktree})`，需要时用 `sourceWorkspace` 指定测试工作空间。清单与显式包名要一致。内核路径由服务参数 `--kernel-path` 配置。
   - 默认复制清理过的配置、字体、图标、语言包、背景主题和插件、表情、插件设置及最小非加密笔记本。`notebookIds:[]` 可跳过笔记，`minimal:true` 只带入语言、外观和外观资源。复制总量上限 512 MiB。
   - 开发目录和附件目录预先建为空的私有实目录。普通模式下可显式启用 `linkAssets:true` 或 `linkDirs`，要求源目录为存在的实目录。共享目录上的写入会修改源工作空间。测上传时保留默认设置。
   - 服务校验独立内核归属后返回 `sandboxId`、`frontendUrl`、`installDir`、`env` 和日志路径。自定义 `publicDir` 时，先核对构建实际使用的清单和 `installDir`。
3. 子代理**用宿主自己的 shell 后台任务**（不要别的 MCP 或同事帮忙起第二个 watch）在该 `worktree` 中运行返回的 `watchCommand`（或带返回的 `env` 跑 `pnpm vite build --watch`）：
   - `vite-plugin-siyuan` 原生读 `SIYUAN_PORT`/`SIYUAN_THEME_DIR`/`SIYUAN_PLUGIN_DIR`，会把产物写进本沙盒安装目录，激活与 `reloadUI` 都只打本沙盒端口；
   - 从后台任务输出等首轮 **`会话就绪`**（注意首轮不打 `build #1 ready`，只有后续热重载才打 `build #N ready` / `failed`）。若报错先读 watch 日志修复。
4. 调 `new_page({ target: "browser", url: frontendUrl })`（`frontendUrl` 由 `sandbox_start` 返回；测移动端把 URL 中 `desktop` 换成 `mobile` 并传 `frontend:"mobile"`）拿到 `pageId`。之后**所有工具调用显式传这个 `pageId`**，只用自己本会话返回的 `uid`（`uid` 在刷新后失效就重新 `take_snapshot`）。
5. **先停自己的 watch，再调 `sandbox_stop({sandboxId})`。** 端口可能复用，残留的 watch 可能向其他内核发送刷新。收到 `cleanupPending:true` 时保留 `path` 与 `warning`，用同一 ID 重试。若 `stopped:false` 且待清理，请勿手动删除可能仍在使用中的目录。

### 主代理串行验收流程

1. 收齐各 worker 的分支与自验结果，合并代码、统一构建并部署到验收工作空间。
2. 主代理调 `launch_client`（已在运行的桌面客户端会被 attach；未运行则启动）→ 用返回的主窗口 `pageId` 串行验收桌面端（若刚构建了新产物且客户端早已开着，先对该页 `navigate_page({type:"reload"})` 再验）。不要同时给多个 agent 开多个 Electron 窗口验收。

## 10. 诊断动画中途短暂裁剪、跳变与运动曲线

适用场景：菜单、气泡、拖拽或 `.b3-menu` 在交互中途被 `overflow:hidden` 容器短暂裁掉一截后又恢复，结束后截图或静态查询已看不到问题。

1. **开启时间线录制（立即返回，不占后续交互的队列）**：

   ```json
   {"pageId":1,"targets":[{"selector":".b3-menu"}],"maxDuration":15000}
   ```

   - `targets` 1–8 个，支持 uid / 唯一 `selector` / 思源语义字段（每项三选一）。selector 允许此刻还不存在（例如点击后才创建的菜单），录制中自动识别出现、消失、节点替换和多义（多义时样本标 `state:"ambiguous"` 而不会拿第一个命中冒充）；uid 跟随原节点。
   - 默认采集 `geometry`/`visibility`/`clipping`/`animations`，**既不采集遮挡也不开屏幕截图采集**。若怀疑元素只在中途被别的浮层/遮罩短暂盖住（结束后 `occludedRatio` 已恢复 0），必须在 `render_start_recording` 的 `include` 中**显式加上 `"occlusion"`**；需要与画面核对时再显式开启视觉帧（独立 JPEG 帧、不滚动、不等 settle，有额外开销）：

   ```json
   {"pageId":1,"targets":[{"selector":".b3-menu"}],"include":["geometry","visibility","clipping","animations","occlusion"],"maxDuration":15000}
   ```

   只想同时保留截图证据时把 `"screenshots"` 也追加到 `include` 数组即可。`occlusion` 开启时即使不开 `clipping`/`geometry` 也会先算祖先裁剪 `visibleBox`，只在可见交集内抽样遮挡（被裁掉的区域不算遮挡）。

2. **在其它工具调用里触发交互**：紧接着调用 `click` / `hover` / `press_key` 或执行操作，然后等动画结束（如 `sleep` 或 `wait_for`）。也可以像普通操作一样等 `maxDuration` 到时自动冻结（默认 15s，上限 60s，页面不 rAF 也会冻结）。若主线程卡顿时长超过 `maxDuration`，窗口在 `startPerfNow + maxDuration` 处硬截止，之后发生的 `click` 标记/帧/动画事件不会混入，已冻结录制会在稍后 `render_stop_recording` 取回。
3. **取结果与关键时刻证据**：
   - `render_stop_recording({pageId, recordingId})` 返回紧凑预览摘要和 `samplesFilePath`（`.json.gz` 受管文件，内含全量 `frames`、`markers` 与未裁剪的全量 `summary.events`）。MCP `events` 最多 50 条：优先前 20 条裁剪类（`clipping`/`viewport_clipping`）与前 10 条遮挡（`occlusion`），其余按时间序补齐，截断标记按最终实际入选数给出（`clippingEventsTotal`/`clippingEventsTruncated`、`occlusionEventsTotal`/`occlusionEventsTruncated`、`eventsTotal`/`previewTruncated`）。重点看：
     - `events` 中 `type:"clipping"` 的连续区间（按目标 `nodeId` 连续性与祖先 `nodeId` 区分：目标节点被替换、missing 或大断档分段，同一祖先改 class 不分裂；两个被未裁剪帧隔开的离散峰是两条事件）：`startMs`/`endMs` 是观测到裁剪的样本时刻、`previousCleanMs` 是同一目标身份之前未裁剪的样本时刻（新替换节点首段为 `null`）、`peakMs`/`maxClippedPx` 是峰值（不超过目标宽/高）、`suspectedAncestor:{selector,property,value,nodeId}` 是峰值帧当时裁剪它的祖先属性值；视口越界单独看 `type:"viewport_clipping"`（`viewport:true`，不归因 DOM 祖先）；
     - **无需遍历 gzip 逐帧找遮挡**：开启过 `occlusion` 时，`render_stop_recording` 的 `events` 直接给出 `type:"occlusion"` 短暂遮挡区间：`{type:"occlusion",target,targetIndex,startMs,endMs,peakMs,maxOccludedRatio,occluders,occludedPoints,decidedPoints,heuristic:true}`（`occluders` 与 `occludedPoints`/`decidedPoints` 取自峰值帧，`decidedPoints = occludedPoints + unoccludedPoints`；只统计 `present`、已判定点 >0、`occludedRatio>0` 且未完全裁掉的连续样本，遇遮挡消失、无法判定 `occludedRatio:null`、节点替换或大断档自动分段，没开 `occlusion` 则 `occlusionEventsTotal` 为 0）；
     - `frameStats`（帧间隔中位/p95/最大与长间隔 top10）、`motion`（`maxSpeedPxPerSec` 与考虑 `dt` 的 `topDisplacementJumps`）、`node_appeared`/`node_replaced`/`visibility_change`/`animation_start`/`animation_end`/`animation_cancel` 事件与 `interactionMarkers`（含 click/pointerdown 时刻，不含按键值）。同一 `Animation` 对象结束后 `a.play()` 重播会再记一对 `animation_start`/`animation_end`，普通 pause/resume 不会重复记 start；页面卡顿或尾段拉取失败不会让整份 stop 失败，而是标 `truncated:true` 与 `truncatedReasons`。
   - 用峰值时刻回查该刻完整历史证据（**`get_render_frame`**，即使 DOM 现在已经恢复或遮挡层已移除也有效；下面 `timeMs` 可直接传某个 `type:"occlusion"` 事件的 `peakMs` 或 `type:"clipping"` 事件的 `peakMs`）：

   ```json
   {"pageId":1,"recordingId":"rec-...","timeMs":312}
   ```

   - 返回的 `targets[0].actualTimeMs`、`targets[0].deltaMs`（`actualTimeMs - timeMs`）标明最近样本时间与偏差：
     - 遮挡事件在峰值回查 `targets[0].sample.occlusion`（`occludedRatio`、`occluders`、`occludedPoints`/`unoccludedPoints`/`unknownPoints`），应与事件的 `maxOccludedRatio` 和 `occluders` 对上；
     - 裁剪事件在峰值回查 `targets[0].sample.clippingAncestors`（每项含 `selector`/`property`/`value`/`nodeId`/`clipBox`/`clippedEdges`）与 `targets[0].sample.clippedEdges`，另有 `visibleBox`/`intersectionRatio`/`computed`/`animations`。
     - 开启过 `"screenshots"` 且有窗口内图像时给出最近的 `screenshot.filePath`（及 `screenshot.deltaMs`，图像与样本不一定一一对应，完整图像索引见 stop 的 `screenshots.indexFilePath`）；`screenshotNote` 会区分“未开启 `screenshots`”与“已开启但附近暂无窗口内 JPEG”。
4. **即时快速排查一次静态状态**：`get_visibility_diagnostics({pageId, selector:".b3-menu", includeAncestors:true})`——不走 settle、不滚动，直接看四边裁剪量（clamp 到目标宽/高）、`clippingAncestors[].clipBox`、`occlusion`（`occludedRatio` 只在已判定点计算；`unknownPoints` 表示未命中目标不算遮挡）与 `visibilityReasons`；fixed/absolute（含 static 目标位于 escaped absolute/fixed 父级内的情况）按包含块规则跳过不该裁它的祖先 overflow。
5. **边界与解读**：裁剪与遮挡是轴对齐盒与 `elementsFromPoint` 抽样的估算，`clip-path`/mask/圆角只标疑点；`frameStats`/速度/跃变是线索而非“掉帧/bug”的因果定论。每页只保留最近 2 份已结束录制（过期报 `RECORDING_EXPIRED`，原始 `.json.gz` 文件仍在磁盘上）。CLI 查目标示例：`sdc render_start_recording --pageId 1 --targets '{"selector":".b3-menu"}' --output-format json`（也可 `--targets '[{"selector":".b3-menu"}]'`），收尾用 `sdc render_stop_recording --recordingId rec-...`。

## 11. 性能卡顿、CPU 节流、动画慢放与 Trace 分析

### A. 交互过程 Trace（不刷新页面）

1. `performance_start_trace({pageId, filePath:"./trace-interact.json.gz"})`：立即返回（默认不刷新不自动停），trace 是浏览器级会话（同 Chrome 其它标签页活动也可能进入 trace；同浏览器只能有一个录制者）。也可以 `autoStop:true` 让工具等 5 秒后直接返回 stop 结果。
2. 调用 `click` / `hover` / `fill` / `evaluate_script` 触发要测的交互。
3. `performance_stop_trace({pageId})`：写入 `.json` 或 `.json.gz`（优先 stop 的 `filePath` 否则 start 的），返回 `summary`（原始微秒 `bounds`、`metrics`、`longTasks` 长任务——按 `rendererThreadScope` 限定在目标 `CrRendererMain` 主线程、每条带 `pid`/`tid`、`rendering` 渲染事件耗时（同主线程口径）、`insightSets` 中 `id`/`insights[].name`/`state`、`customTracks`）。
4. 深入具体 insight：从 `summary.insightSets` 挑 `id` 与其中实际存在的 `insights[].name` 调 `performance_analyze_insight({pageId, insightSetId, insightName})`，读取 `title`/`description`/`state`、`metricSavings`（FCP/LCP/TBT/INP 为 ms，CLS 为分数）、`model` 关键数值和 `relatedEvents` 的脚本 URL/调用栈/事件时间。名字写错会返回 `INSIGHT_NOT_FOUND` 并列出可用名称。
5. 自定义扩展轨（插件/主题关键阶段计时）：

   ```js
   performance.measure('open-menu', {
     start: performance.now(),
     duration: 42,
     detail: { devtools: { dataType: 'track-entry', track: 'plugin-menu', trackGroup: 'plugin-trace' } }
   });
   ```

   随后 `performance_analyze_custom_track({pageId, trackName:"plugin-menu"})`（两种分析都基于本页受管分析副本读取，不怕同名导出路径被其它页覆盖）：不传 `trackGroup` 遇到同名跨组时看 `ambiguityHint` 再补 `trackGroup` 消歧；`min`/`max` 用 `summary.bounds` 时间轴的绝对 µs 过滤，`pageIdx` 0 起、`pageSize` 默认 50 最大 500；`byName` 给 inclusive 时长汇总，条目 `startMs` 为相对 `bounds.min` 的毫秒。

### B. 加载性能 Trace

trace 后台安全时长上限为 `safetyLimitMs`（120s）：到时自动后台停止并释放浏览器 owner 槽，随后 `performance_stop_trace` 仍可正常取回并写盘（结果带 `autoStoppedBySafetyLimit:true`）；若 `stop` 传了非法或越界的 `filePath`，工具会在结束录制前先报错，原录制仍在继续，可改用合法路径重新 stop。

`performance_start_trace({pageId, reload:true, ignoreCache:true, autoStop:false})` 先启动 trace 再复用本页 `navigate(reload)`（保留 sandbox 与外观回放），`ignoreCache` 只在刷新期间临时禁用缓存并在 `finally` 恢复；结束后同样用 `performance_stop_trace` 取摘要与 insight（如 `LCPBreakdown`、`RenderBlocking`、`DocumentLatency`）。trace 可跨文档导航，但 render 录制遇主文档导航会标 `interrupted:true` 停止采样（保留中断前样本）。

### C. CPU 与动画慢放定格（注意恢复现场）

- CPU 降速复现卡顿：`emulate({pageId, cpuThrottlingRate:4})`（4 倍 CPU 节流，设置跨刷新回放），复现后用 `emulate({pageId, cpuThrottlingRate:1})` 或 `emulate({pageId})` 恢复不限制（`overrides.cpuThrottlingRate:null`）。
- 动画慢放/定位截图：先 `list_animations({pageId, selector:".b3-menu"})`（不传目标列全文档），再 `control_animations({pageId, selector:".b3-menu", action:"setPlaybackRate", playbackRate:0.25})` 慢放，或 `control_animations({..., action:"seek", timeMs:120})` 直接暂停定位到 120ms 本地时间——此时调 `take_screenshot` 即可定格截图（`settle` 不会替你播放动画）。
- **恢复现场**：查看后务必 `control_animations({..., action:"setPlaybackRate", playbackRate:1})` 再 `control_animations({..., action:"resume"})`，避免桌面一直停在慢放/暂停状态。只支持 Web Animations API 动画，不接管任意 JS `requestAnimationFrame` 循环。

## 12. 原生 MP4 视频交付

1. `screencast_start({pageId, filePath:"./menu.mp4", fps:15})`：立即开始原生录制（`audio:false` 无声音），期间正常交互（也可同时开 render 时间线录制）。
2. `screencast_stop({pageId})`：从 start 的流读完整 MP4 写到 `filePath`（省略则写受管临时文件），返回 `filePath`/`bytes`/`clock`。录制可跨导航；最长内置 120s 安全上限（到时自动停好后下一次 `screencast_stop` 会返回这份已完成的录制并带 `autoStopped:true`）。
3. 限制：不支持原生 MP4 的旧 Chrome/Electron 会报 `SCREENCAST_UNSUPPORTED`（不会生成假 mp4），请改用 `render_start_recording` 加 `include:[...,"screenshots"]` 采视觉帧序列。`--sandbox-only` 会话禁止 `browserWindow:true`（报 `SANDBOX_ONLY`）；`filePath` 只能写到 cwd、系统临时目录或 `--filesystem-root` 下（`--allow-unrestricted-paths` 放开，越界报 `PATH_NOT_ALLOWED`）。
