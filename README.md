# siyuan-devtools

让 Agent 在真实思源前端里检查样式、操作编辑器、读取控制台和网络请求、截图。可以连接桌面客户端（Electron），用 Chrome 打开已有内核，也可以为主题或插件单独启动临时内核。

[配置 MCP](#配置-mcp) · [使用命令行](#使用命令行) · [沙盒与多 Agent 并发](#沙盒与多-agent-并发) · [工具速查](#工具速查) · [启动参数](#启动参数) · [常见问题](#常见问题)

## 选一个调试环境

需要 Node.js ≥ 24.0.0，推荐使用 Node.js 26 LTS。桌面端需要本机安装思源，浏览器模式默认使用本机 Chrome。独立沙盒还需要思源的内核程序。

| 目标 | 第一次调用 | 下一步 |
| --- | --- | --- |
| 查看真实桌面窗口 | `launch_client({})` | 直接用返回的 `page.pageId`。`mode` 表示连接了已有客户端还是启动了新客户端 |
| 用 Chrome 看正在运行的思源 | `new_page({ target: "browser", url: "http://127.0.0.1:6806/stage/build/desktop/" })` | 换成实际地址，使用返回的 `page.pageId` |
| 在独立工作空间改主题或插件 | `sandbox_start({ worktree: "/path/to/project", minimal: true })` | 用返回的 `env` 启动构建，再用 `new_page` 打开 `frontendUrl` |

单环境开发先调用 `launch_client({})`，确认工作空间后直接使用 `page.pageId`。需要 Chrome 预览时，使用 `new_page({target:"browser",frontend:"desktop"})` 或 `mobile`。工具先沿用桌面端的协议。仅自动发现的回环地址带非默认 HTTPS 端口且 Chrome 报 `ERR_CERT_AUTHORITY_INVALID` 时，才会在剩余时间内尝试一次同主机、同端口的 HTTP 预览。显式 `url`、`--url`、远程地址和沙盒均不切换协议。

**`new_page` 不会启动思源内核。** 普通会话中默认连接已运行的 Electron，桌面端尚未运行时请用 `launch_client`。只列页面用 `list_pages`，不会拉起浏览器或桌面端。

> [!IMPORTANT]
> 仅向可信调用方提供这些工具。桌面操作会影响实际工作空间，`evaluate_script` 可以执行页面脚本。沙盒用于分开测试数据和刷新范围，内核与插件仍以宿主进程权限运行。并行调试建议使用独立的 `--sandbox-only` 会话和测试数据。

## 配置 MCP

把下面的配置加入 MCP 客户端。包名命令 `siyuan-devtools` 通过 stdio 提供服务，直接持有本次会话的页面和进程。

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

仅使用沙盒时，在 `args` 末尾追加 `"--sandbox-only"`。不需要可见的 Chrome 窗口时再追加 `"--headless"`。

### 第一次检查页面

假设要找出思源编辑器某一段的实际行高。下面用 `工具名(参数)` 表示 MCP 调用，`pageId` 和 `uid` 都换成本次返回值。

1. `launch_client({})` 拿到主窗口。若需要核实工作空间，传 `workspace` 的绝对路径。
2. `take_snapshot({ pageId: 1, maxElements: 80 })` 查找目标段落的 `uid`。元素太多时传 `selector`，只看命中的子树。
3. 调用 `get_css_styles`，读取 `computed["line-height"]`，展开匹配规则定位文件和行号。

```json
{
  "pageId": 1,
  "uid": "1_12",
  "computedProperties": ["line-height"],
  "includeMatchedRules": true,
  "includeInherited": true
}
```

要留一张局部截图，可接着调用 `take_screenshot({ pageId: 1, uid: "1_12", filePath: "./paragraph.png" })`。同一页重新取快照、导航或移除元素后，请重新取得 `uid`。另一个页面的快照不影响这页。

## 使用命令行

安装后可用 `sdc`（长名 `siyuan-devtools-cli`）。它和 stdio MCP 提供同一套工具，各自持有会话。请在打开页面的那一端继续调用，两个入口之间不能传递 `pageId` 或 `uid`。

```bash
npm install -g siyuan-devtools
sdc launch_client
sdc list_pages
sdc take_snapshot --maxElements 30
sdc get_css_styles --selector html --computedProperties font-size --output-format json
sdc take_screenshot --filePath ./siyuan.png
sdc stop
```

示例在单一选中页上操作。多页时显式传 `--pageId`。只想连运行中的内核，可把 `sdc launch_client` 换成 `sdc new_page --target browser --frontend desktop --url http://127.0.0.1:6806/stage/build/desktop/`。

### 会话与输出

- 直接调用工具会在需要时自动启动后台 daemon。`sdc status` 查看状态。`sdc start` 会先校验配置，**重启同 ID 的 daemon**，适合修改启动参数后使用。`sdc stop` 回收该会话。
- 默认共用一个 daemon。要分开任务，在每条命令传同一个 `--session-id <id>`，或在当前 shell 设置 `SIYUAN_DEVTOOLS_SESSION_ID`。ID 只能包含十六进制字符和连字符，例如 UUID。两个 daemon 仍可能连接到同一个桌面客户端。
- `sdc <工具名> --help` 查看该工具的参数。`--pageId` 和 `--page-id` 都可用。列表写成 `--text 保存 确认`。`drag` 的 `--from` 和 `--to` 使用 JSON 对象字符串（严格目标对象，仅 `uid`/`selector`/`blockId`/`dataType`/`dataSubtype`；含多余字段时 MCP SDK `tools/call` 返回 `Input validation error` 文本错误，CLI/直接 ToolHandler 调用返回 `INVALID_ARGUMENT`）。对象数组（如 `render_start_recording` 的 `--targets`）可写多个 JSON 对象或一个 JSON 数组字符串（`--targets '{"selector":".menu"}' '{"selector":".item"}'`）。值以短横线开头时可写 `--value=--text`。
- `--output-format` 默认为 `md`，脚本可用 `json`。失败时退出码为 1，错误通常含 `code` 和 `message`。图片内容写入临时文件并输出路径。`--rpc-timeout` 默认 `180s`，接受 `90s`、`5m`、`1h` 这样的时长。

<details>
<summary>daemon 通信、版本与运行时目录</summary>

daemon 用本地 socket（Windows 用命名管道）提供工具。CLI 调用前查询状态，只在当前工具的输入 schema 与 daemon 不兼容时阻止调用，版本不同只会警告。需要同步时执行 `sdc start`，并带上该会话需要的启动参数。

启动时先在同级私有暂存目录写好 `owner.json`（PID、令牌和进程启动时间），再原子 rename 发布为 `daemon.lock/owner.json`。回收旧锁与释放锁时先核实归属再移到隔离区，避免误删新锁。停止请求会校验所有者令牌。实现见 [daemon 客户端](src/daemon/client.ts)、[运行时与路径](src/daemon/runtime.ts)、[启动锁](src/daemon/lock.ts)与[PID 文件](src/daemon/pid.ts)。

Linux / macOS 使用 `$XDG_RUNTIME_DIR/siyuan-devtools-mcp` 或 `/tmp/siyuan-devtools-mcp-<uid>`，Windows 使用 `%TEMP%\siyuan-devtools-mcp`。指定会话会在 `siyuan-devtools-mcp` 后追加 `-<id>`。

</details>

### 安装 Agent Skill

```bash
sdc install --skills
sdc install --skills --check
# 更新后核对全局安装，过期时运行 sdc install --skills --global
sdc install --skills --global --check
```

默认安装到当前项目的 `.agents/skills/siyuan-devtools`。安装和检查命令都可加 `--global` 指向 `~/.agents/skills/siyuan-devtools`。随包复制[入口](skills/siyuan-devtools/SKILL.md)和参考文件，`.installed.json` 记录版本和文件摘要。

## 沙盒与多 Agent 并发

[调试工作流](skills/siyuan-devtools/references/workflows.md)适用于开发思源主题、插件和比较不同分支。每个任务使用独立的工作目录、DevTools 会话、沙盒内核和 watch 进程。Chrome 的 `isolatedContext` 可以隔离 Cookie 和存储，连到同一思源内核的页面仍会一起收到 `reloadUI`。

### 和 vite-plugin-siyuan 一起使用

1. **开沙盒**。用 `--sandbox-only` 启动服务，在自己的会话调用 `sandbox_start`。填项目和源工作空间的实际路径。只测外观时推荐以下参数。

   ```json
   {
     "worktree": "/path/to/theme-project",
     "sourceWorkspace": "/path/to/test-workspace",
     "minimal": true
   }
   ```

2. **启动构建**。在项目根用返回的 `env` 运行 [vite-plugin-siyuan](https://github.com/svchord/vite-plugin-siyuan) 的 `pnpm vite build --watch`。Bash 可直接运行返回的 `watchCommand`。DevTools 不会替你启动或停止 watch。只检查已有前端时可以跳过。
3. **打开页面**。等首轮打印“会话就绪”，调用 `new_page({ target: "browser", url: frontendUrl })`。测移动端时把地址中的 `/desktop/` 换成 `/mobile/` 并传 `frontend: "mobile"`。每次调用显式带上自己的 `pageId`。
4. **检查改动**。后续 `build #N ready` 表示写盘和校验完成，刷新请求可能还在排队。确认新文档已加载、目标样式生效后再截图，刷新后重新取快照。
5. **回收**。先停自己的 watch，再调用 `sandbox_stop({ sandboxId })`。这样即使端口被复用，旧 watcher 也不会给新内核发刷新请求。

| `sandbox_start` 返回值 | 使用方式 |
| --- | --- |
| `sandboxId` | 保存到回收完成，重试时沿用原 ID |
| `kernelUrl`、`port`、`frontendUrl` | 分别是内核地址、内核端口、桌面 Web 前端入口 |
| `env` | 将 `SIYUAN_PORT`、`SIYUAN_THEME_DIR`、`SIYUAN_PLUGIN_DIR` 一起传给本次构建进程 |
| `installDir` | 本次开发包的真实安装目录，已经包含包名。目录变量只到 `themes` 或 `plugins` 这一级 |
| `workspaceDir`、`homeDir`、`logs.kernel` | 临时工作空间、内核 home 目录和日志文件 |

`worktree` 只用于查找 `public/theme.json` 或 `public/plugin.json`，不会创建分支或切换终端目录。两种清单并存时传 `kind`。没有标准位置的清单时传 `kind` 和 `packageName`。显式包名必须与找到的清单一致。使用自定义 `publicDir` 时核对 `installDir` 是否与实际包名匹配。

### 哪些数据进入沙盒

未指定 `sourceWorkspace` 时从上次使用的工作空间派生。单次复制的文件总量上限为 512 MiB。

| 选项 | 复制和共享范围 |
| --- | --- |
| `minimal:true` | 只派生语言、外观配置及外观资源。跳过其他包、插件设置和笔记，不能指定非空 `notebookIds` 或共享目录 |
| 默认 | 复制处理后的配置、外观资源、其他主题和插件、表情、`data/storage/petal`，以及最小的合格笔记本。开发包与 `data/assets` 目录初始为空 |
| `notebookIds:[]` | 不带笔记，保留默认的其他包和插件设置。也可以显式指定有效、未加密的笔记本 ID |
| `linkAssets:true`、`linkDirs` | **可写共享，修改会写回源工作空间**。`linkDirs` 只允许额外的真实数据目录，不能共享笔记本、`assets`、`storage`、`plugins`、`themes` 或 `emojis` |

沙盒会禁用同步，清空派生配置里的访问授权码，移除 `user`、`repo`、`api`、`uiLayout`。插件设置等仍可能包含敏感数据。复制背景包时跳过内部链接和特殊文件。建议使用专门的测试工作空间。

### 路由与回收

- 内核使用独立的 `--workspace`、`--home-dir` 和随机端口。`timeout` 默认 60000 ms，`getWorkspaceInfo` 核对工作空间通过才返回。内核程序由服务启动参数 `--kernel-path` 指定，默认从思源安装目录查找。
- 沙盒启动后默认用 Chrome。仅一个活动沙盒且未连接桌面端时可省略 URL。多个候选报 `AMBIGUOUS_KERNEL`。最后一个沙盒停止后，省略地址会报 `SANDBOX_NOT_RUNNING`，不会自动连到 6806。
- `--sandbox-only` 禁止 `launch_client`、Electron 和可写共享目录，限制 `new_page`、`navigate_page` 的目标并关闭跨沙盒弹出页。它不能拦截所有网络请求或隔离系统权限。
- `sandbox_stop` 按沙盒 ID 关闭所属页面，复核工作空间并确认内核退出后才删除目录。收到 `cleanupPending:true` 时查看 `warning` 和 `path`，用同一个 ID 重试。`stopped:false` 且待清理时不要手动删目录。已清理的 ID 再停会返回 `alreadyStopped:true`。
- 断开 stdio 或 `sdc stop` 也会尝试回收。需要诊断时用 `--log-file`。详见[沙盒设计](docs/multi-agent-sandbox-design.md)。

## 工具速查

共 41 个工具。完整参数、返回字段和错误码见[工具参考](skills/siyuan-devtools/references/tools.md)，任务示例见[调试工作流](skills/siyuan-devtools/references/workflows.md)。

| 任务 | 工具 |
| --- | --- |
| 管理客户端和内核 | `launch_client`、`sandbox_start`、`sandbox_stop` |
| 选择和导航页面 | `list_pages`、`new_page`、`select_page`、`close_page`、`navigate_page`、`wait_for` |
| 定位和交互 | `take_snapshot`、`click`、`hover`、`fill`、`type_text`、`upload_file`、`press_key`、`drag` |
| 样式、脚本和截图 | `get_css_styles`、`evaluate_script`、`take_screenshot` |
| 外观、视口与 CPU 节流 | `emulate`、`resize_page` |
| 控制台和网络 | `list_console_messages`、`get_console_message`、`list_network_requests`、`get_network_request` |
| 弹窗 | `list_dialogs`、`handle_dialog` |
| 性能指标、Trace 与自定义轨 | `get_performance_metrics`、`performance_start_trace`、`performance_stop_trace`、`performance_analyze_insight`、`performance_analyze_custom_track` |
| 原生录屏与渲染时间线 | `screencast_start`、`screencast_stop`、`get_visibility_diagnostics`、`render_start_recording`、`render_stop_recording`、`get_render_frame` |
| 动画枚举与控制 | `list_animations`、`control_animations` |

页面级工具省略 `pageId` 时使用当前选中页。`select_page` 和 `close_page` 必须传 `pageId`。新窗口会自动登记，已有选中页时不会抢占它。目标定位三选一，使用最近快照的 `uid`、唯一匹配的 CSS `selector`，或 `blockId`、`dataType`、`dataSubtype` 的唯一匹配组合。

<details>
<summary>快照、编辑器输入与动作反馈</summary>

- `take_snapshot` 的 `dom` 模式保留思源块属性，包含常规交互元素和 open shadow DOM。`accessibility` 模式通过 CDP 读取无障碍树，适合检查角色和名称。指定 `selector` 时 `maxElements` 只限制目标子树。
- 普通输入框或下拉框用 `fill`。测试 Protyle 逐键输入时，先 `click` 聚焦编辑区，再用不带目标的 `type_text`。上传可指定文件输入框，也可以点击按钮触发文件选择器。
- 交互后短暂等待 DOM 稳定。动作发生导航、打开窗口、触发对话框或控制台报错时，结果可带 `navigation`、`openedPages`、`dialogs`、`consoleErrors`。支持 `includeSnapshot:true` 的动作会返回新快照，该页旧 `uid` 随即失效。
- `wait_for` 对任意候选文本做大小写敏感、空白归一化的子串匹配，可跨内联元素和 frame 查找。默认包含隐藏文本，只等可见内容时传 `visible:true`。成功时不附带快照。
- 普通 MCP 对象结果同时给出 JSON 文本和 `structuredContent`。快照正文在 `content`，结构化部分只含 `pageId`、`mode`、`count`、`truncated`，CLI 的 JSON 输出会补上 `text`。工具错误为 `isError:true`，文本包含 `code` 和 `message`。

</details>

<details>
<summary>CSS 来源、伪元素与设备模拟</summary>

- `get_css_styles` 用 `computed` 表示最终计算值。`includeMatchedRules` 和 `includeInherited` 给出来源文件、行号及声明。声明的 `resolved` 只在该声明含可解析的 `var()` 时出现。它表示变量代入结果，判断生效值请看 `computed`。
- 匹配规则默认过滤浏览器 UA 样式，支持分页。传 `pseudo: "before"` 或 `"after"` 可读伪元素的样式与 CDP 四边形，`inline` 等信息仍属于宿主。继承链中宿主标为 `isHost:true`、`inheritedDepth:0`。
- `emulate` **整组替换** `viewport`、`theme`、`density`、`colorScheme`、`reducedMotion`、`cpuThrottlingRate`，省略的项会恢复原值（`cpuThrottlingRate` 传 `1` 或省略即恢复不节流，`overrides.cpuThrottlingRate` 为 `null`）。主题和密度通过样式表、DOM 属性与内存配置核对，只影响当前页面；CPU 节流通过本页生命周期 CDP 设置 `Emulation.setCPUThrottlingRate`（未用过不多发，会话释放尽力恢复 1），均在导航和重载后自动回放，失败会尽力回滚。移动端不支持 `compact`。
- `resize_page` 只调视口尺寸。Electron 由服务启动时改实际窗口内容尺寸，连接已有窗口或使用 Chrome 时用 CDP 模拟。要换前端请用 `new_page`，单独缩窄桌面页不会切换到移动前端。

</details>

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

<details>
<summary>弹窗、控制台、网络与大文件</summary>

- Chrome 中触发 CDP 事件的弹窗在动作期间按 `dialogPolicy` 处理，默认 `dismiss`。动作外会保持 `pending`，可在 `list_pages` 查看 `pendingDialogId`，用 `handle_dialog` 接受或取消。`list_dialogs` 最多保留 100 条。Electron 主进程原生弹窗可能阻塞调试端口，需在桌面处理。思源的 `.b3-dialog` 属于 DOM，照常取快照和点击。
- 控制台和网络先列摘要，再用 `id` 取详情。主文档导航会清掉旧控制台消息，序号继续增长。网络保留最近 300 条请求摘要，每页响应体缓存上限 8 MiB。较大或二进制响应体会写文件并返回路径，导航后浏览器可能已释放旧响应体。
- `get_performance_metrics` 读取当前文档的导航、绘制、资源、JS 堆与 CDP 指标，不触发重载或录制 trace。
- `take_screenshot` 指定 `filePath` 后返回路径、类型和字节数。省略路径时小图直接返回，超过约 2 MB 自动保存到系统临时目录的 `siyuan-devtools-artifacts` 下，返回 `autoSaved:true`。后续保存会定期清理超过 24 小时的受管文件。
- 截图写入、上传读取默认限于服务工作目录和系统临时目录。需要其他路径时用 `--filesystem-root` 追加一个允许目录。

</details>

## 启动参数

适用于 `siyuan-devtools` 和 `sdc start`。同一项按命令行、`--config` JSON 文件、环境变量、默认值的顺序取值。配置文件用 camelCase 键。`siyuan-devtools --help` 可查完整选项。

```json
{
  "target": "browser",
  "headless": true,
  "port": 6806,
  "viewport": "390x844",
  "logFile": "./siyuan-devtools.log"
}
```

| 参数 | 环境变量 | 默认值或用途 |
| --- | --- | --- |
| `--target` | `SIYUAN_DEVTOOLS_TARGET` | 普通会话默认 `electron`，也可选 `browser` |
| `--headless` / `--no-headless` | `SIYUAN_DEVTOOLS_HEADED` | Chrome 默认有头。环境变量设为 `0`、`false`、`no` 或 `off` 切换为无头 |
| `--port` | `SIYUAN_PORT` | Chrome 连接的内核端口，默认 `6806` |
| `--url` | — | Chrome 默认前端地址 |
| `--viewport` | — | 新页面视口，例如 `390x844` |
| `--browser-channel` | `SIYUAN_DEVTOOLS_BROWSER_CHANNEL` | 默认 `chrome` |
| `--workspace` | `SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE` | 启动或连接桌面端时核实的工作空间，工具参数 `workspace` 优先 |
| `--electron-path` | `SIYUAN_DEVTOOLS_ELECTRON_PATH` | 桌面程序路径，默认自动查找；显式指定后若不存在直接报错，不回退其它安装 |
| `--electron-port` | `SIYUAN_DEVTOOLS_ELECTRON_PORT` | 桌面端 CDP 调试端口，与内核端口分开 |
| `--electron-cdp-url` | `SIYUAN_DEVTOOLS_ELECTRON_CDP_URL` | 桌面端 CDP 地址，同一配置层内优先于调试端口 |
| `--sandbox-only` | `SIYUAN_DEVTOOLS_SANDBOX_ONLY` | 设为 `1` 限制为本会话的沙盒 |
| `--kernel-path` | `SIYUAN_DEVTOOLS_KERNEL_PATH` | 沙盒内核程序，默认自动查找 |
| `--filesystem-root` | `SIYUAN_DEVTOOLS_FILESYSTEM_ROOT` | 追加截图和上传的允许根目录 |
| `--allow-unrestricted-paths` | `SIYUAN_DEVTOOLS_ALLOW_UNRESTRICTED_PATHS` | 设为 `1` 放开截图和上传路径 |
| `--allow-insecure` | `SIYUAN_DEVTOOLS_ALLOW_INSECURE` | 设为 `1` 允许非回环地址的明文 HTTP |
| `--log-file` | `SIYUAN_DEVTOOLS_LOG_FILE` | 追加诊断日志。stdio 服务的 stdout 留给 JSON-RPC |
| `--config` | `SIYUAN_DEVTOOLS_CONFIG` | JSON 配置文件路径，未知键或字段类型错误会阻止启动 |
| `--session-id` | `SIYUAN_DEVTOOLS_SESSION_ID` | 仅适用于 daemon CLI，默认共享会话 |

### 桌面端和 Chrome 的生命周期

`launch_client` 优先连接已有调试端点。未显式配置时读取并校验 `DevToolsActivePort`。只有尚无运行中的桌面端时才会启动客户端，传 `--remote-debugging-port=0`，从文件取得实际调试端口。未指定工作空间时默认查找 `~/.config/siyuan/workspace.json` 中最后一个仍然存在的工作空间。

| 连接方式 | `close_page` | 结束 DevTools 会话 |
| --- | --- | --- |
| Electron `attach` | 只解除跟踪 | 保留原有客户端 |
| Electron `launch` | 只解除跟踪 | 关闭本次启动的客户端，保留工作空间 |
| Chrome `browser` | 关闭标签页，不能单独关闭最后一页 | 关闭服务持有的浏览器 |

返回的 `kernelUrl` 和 `kernelPort` 才是内核地址和端口。普通 Chrome 会话按工具 `url`、服务 `--url`、已连接的桌面内核、默认内核端口的顺序选地址。Electron 仅支持 `frontend: "app"`，需要 `desktop` 或 `mobile` 时使用 Chrome。

桌面端通过主窗口的同源会话核实工作空间，沿用已有登录状态，服务不读取个人 API Token。启用访问授权码时可能停在 `/check-auth`，可先手动启动带远程调试端口的思源并解锁，再调用 `launch_client`。没有指定工作空间且无法核实时，`workspaceDir` 可能为 `null`。

## 常见问题

| 现象或错误码 | 处理方式 |
| --- | --- |
| `CLIENT_NOT_RUNNING` | `new_page` 找不到桌面客户端。调用 `launch_client`，或者走沙盒流程 |
| `ELECTRON_ATTACH_REQUIRED` | 客户端在运行，调试端点不可用。核对 `--electron-cdp-url` 或 `--electron-port`，或保存工作后手动退出客户端，再用 `launch_client` 启动 |
| `ELECTRON_DEBUG_PORT_UNAVAILABLE` | 服务启动的客户端没有提供有效的 `DevToolsActivePort`。服务会关闭本次启动的进程，检查日志和客户端路径 |
| `WORKSPACE_MISMATCH` / `WORKSPACE_UNVERIFIED` | 当前工作空间与指定路径不符，或尚无法核实。检查主窗口、登录状态和传入的 `workspace` |
| `SIYUAN_SERVER_UNAVAILABLE` | 检查目标内核、前端地址和端口。Chrome 不会替你启动桌面端 |
| `STALE_UID` / `SELECTION_AMBIGUOUS` | 核实 `pageId`，重新取快照，或用唯一的选择器或块属性组合 |
| `DIALOG_OPEN` | 先用 `list_dialogs`、`handle_dialog` 处理待决弹窗，再继续读取页面 |
| `PATH_NOT_ALLOWED` | 改用允许目录中的文件，或在服务启动时指定 `--filesystem-root` |

## 参与开发

CI 在 Ubuntu 和 Windows 上验证 Node.js 24 和 26，发布使用 Node.js 26。

```bash
pnpm install
pnpm run check
pnpm run build
node dist/bin/siyuan-devtools-mcp.js
```

| 验证范围 | 命令和前提 |
| --- | --- |
| 类型、Vitest 与工具契约 | `pnpm run check`。有意更新契约时用 `pnpm run test:update-snapshots` 并逐行检查差异 |
| 构建后的 MCP 握手、CLI 和模拟内核 | `pnpm run test:smoke` |
| 本地夹具与真实 Chrome | `pnpm run test:e2e`，无需运行思源 |
| daemon 内存基准 | `pnpm run test:memory` |
| 真实内核与 Chrome | 构建后运行 `node scripts/mcp-smoke.mjs --scenario sandbox` |
| 按场景回归 | `node scripts/mcp-smoke.mjs --list` 列出场景。可单跑 `--fixture-only --scenario fixture-core`，省略筛选参数执行完整回归 |
| 桌面客户端 | `node scripts/electron-smoke.mjs` 需要没有正在运行的客户端，`node scripts/electron-attach-smoke.mjs` 自带临时客户端 |

<details>
<summary>按调用路径阅读源码</summary>

- [stdio 入口](src/index.ts)和 [CLI](src/cli.ts) 分别启动服务或连接 [daemon](src/daemon/)。[配置解析](src/config/)处理命令行、文件和环境变量，[工具命令](src/cli/tool-cli.ts)从工具 schema 生成参数。
- [McpServer](src/McpServer.ts) 注册[工具](src/tools/tools.ts)，[ToolHandler](src/ToolHandler.ts) 处理校验、调度、页面注入和取消，[McpResponse](src/McpResponse.ts) 组织返回内容。工具参数 zod schema 集中在 [src/tools/schemas/](src/tools/schemas/) 纯叶层模块（仅依赖 zod 与同目录文件），`ToolDefinition.ts` 只做元数据类型与 handler 参数绑定，各领域 `src/tools/*.ts` 只做元数据与业务委托，[types.ts](src/types.ts) 只放非工具的跨域模型。
- [BrowserManager](src/BrowserManager.ts) 管理 Chrome 与隔离上下文并委托 [ElectronManager](src/electron/ElectronManager.ts) 处理桌面端连接/窗口（探测与参数在 `src/electron/`），[McpContext](src/McpContext.ts) 协调页面注册、ID/任务队列、主窗口采纳与沙盒生命周期，[PageDiscovery](src/page/PageDiscovery.ts) 负责页面/窗口自动发现，[McpPage](src/McpPage.ts) 作为组装门面委托各领域服务。[PageDriver](src/drivers/PageDriver.ts) 处理视口、截图和聚焦差异。
- [页面模块](src/page/)按领域分到 `actions/`（交互/脚本/动作反馈）、`snapshot/`（DOM/无障碍快照与在 Node 侧保留元素句柄的 [SnapshotStore](src/page/snapshot/SnapshotStore.ts)）、`appearance/`（外观与 CSS）、`rendering/`（渲染时间线/动画/可见性）、`performance/`（性能指标/trace 录制与离线分析）和 `recording/`（截图/录屏），和[页面内脚本](src/page-scripts/)协作获取快照、规则和性能数据。[事件收集器](src/collectors/)跟踪控制台、网络和弹窗，[ArtifactStore](src/ArtifactStore.ts) 存储大文件。
- [沙盒](src/sandbox/)负责推断开发包、派生工作空间、启动和回收内核。[内核协议](src/kernel.ts)也用于桌面工作空间核验。[冒烟场景](scripts/smoke_scenarios/)可作为 MCP 客户端调用示例。

</details>

工具设计参考 [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)。
