# siyuan-devtools

面向 agent 的**思源前端 MCP server**：默认连接/启动真实思源桌面客户端（Electron），也支持用 Chrome + `playwright-core` 打开思源前端页面；提供细粒度的页面、交互、样式读取、脚本、截图与设备模拟工具。

工具面参考 [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)：工具小而确定、用 `pageId` 路由页面、优先返回语义摘要 / JSON、重资产优先给路径。

## 配置 MCP 客户端

发布包提供两个 bin：

- `siyuan-devtools-mcp`：MCP server（stdio），浏览器 / 桌面客户端会话由该进程持有。
- `siyuan-devtools`：仅用于安装 skill（`install --skills`）。

```json
{
  "mcpServers": {
    "siyuan-devtools": {
      "command": "npx",
      "args": ["-y", "-p", "siyuan-devtools@latest", "siyuan-devtools-mcp"]
    }
  }
}
```

或者全局安装后直接运行：

```bash
npm install -g siyuan-devtools@latest
siyuan-devtools-mcp
```

本地开发时可直接跑：

```bash
pnpm build
node dist/bin/siyuan-devtools-mcp.js
```

要求 Node >= 22.18，以及：

- 默认 `target:"electron"`：本机已安装思源桌面客户端；MCP 会优先 attach 已有客户端（需带 `--remote-debugging-port=9222`），否则自动启动一个桌面客户端（默认读取 `~/.config/siyuan/workspace.json`，复用最后存在的思源工作空间，保留主题、外观和个人插件配置）。
- `target:"browser"`：本机已安装 Chrome（默认 `channel: "chrome"`）；默认访问本地思源内核（`http://127.0.0.1:${SIYUAN_PORT:-6806}`）。内核未运行时 MCP 会自动启动（或复用已带调试端口的）思源桌面客户端；也可传 `url` 或设置 `SIYUAN_PORT` 指向已运行实例。

如果本机已有思源桌面客户端在运行但没有开启远程调试端口，`new_page` 会报 `ELECTRON_ATTACH_REQUIRED`：用 `SiYuan --remote-debugging-port=9222` 重启即可让 MCP attach，或关闭它后让 MCP 启动，或显式使用 `target:"browser"`。

## 工具

| 分类 | 工具 |
|---|---|
| 页面 | `list_pages`、`new_page`、`select_page`、`close_page`、`navigate_page`、`wait_for` |
| 快照与交互 | `take_snapshot`、`click`、`hover`、`fill`、`press_key`、`drag` |
| 读取与调试 | `get_css_styles`、`evaluate_script`、`take_screenshot`、`list_console_messages` |
| 环境 | `emulate`、`resize_page` |

元素目标支持两种写法（二选一）：`take_snapshot` 返回的 `uid`（推荐），或唯一命中的 CSS `selector`。完整参数见 `skills/siyuan-devtools/references/tools.md`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `SIYUAN_DEVTOOLS_TARGET` | `electron` | `new_page` 的默认目标；设为 `browser` 可退回浏览器默认 |
| `SIYUAN_DEVTOOLS_ELECTRON_PATH` | 自动查找 | 思源桌面端可执行文件路径（如 `C:\Users\<user>\AppData\Local\Programs\SiYuan\SiYuan.exe`） |
| `SIYUAN_DEVTOOLS_ELECTRON_CDP_URL` | 未设置 | 显式指定桌面端 CDP 地址（如 `http://127.0.0.1:9222`）；显式配置失败会直接报错 |
| `SIYUAN_DEVTOOLS_ELECTRON_PORT` | `9222`（仅探测） | 显式指定桌面端 CDP 端口；未设置时只探测默认 9222 |
| `SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE` | 自动探测（思源上次工作空间） | electron launch 或 browser 自动拉起桌面端的工作空间路径；`new_page(workspace)` 优先 |
| `SIYUAN_PORT` | `6806` | browser 模式下思源端口，用于拼默认前端 URL；显式设置后不可达时不会自动拉起桌面端 |
| `SIYUAN_DEVTOOLS_HEADED` | 有头（显示窗口） | 设为 `0` / `false` / `no` 时 browser 模式改用 headless Chrome |
| `SIYUAN_DEVTOOLS_BROWSER_CHANNEL` | `chrome` | browser 模式下 `playwright-core` 的浏览器 channel（如 `chrome` / `msedge`） |
| `SIYUAN_DEVTOOLS_ALLOW_INSECURE` | 未设置 | 设为 `1` 允许 browser 模式非 loopback 的明文 HTTP URL |

electron 两种模式的生命周期：

- **launch**：没有已有客户端时由 MCP 启动；默认从 `~/.config/siyuan/workspace.json` 取最后一个仍存在的工作空间并传 `--workspace`，同时传 `--port`。显式 `workspace` 或环境变量优先。关闭 MCP 或 `close` 时关闭本次启动的桌面端，不删除工作空间。
- **attach**：连接已开启远程调试端口的客户端；`close_page` 只解除跟踪、不关闭窗口，MCP 断开时也不会关闭用户客户端。

browser 模式默认以有头 Chrome 打开思源前端；页面通过常驻 CDP 会话做视口/设备模拟与截图，`take_screenshot` 不会重置移动端模拟，并开启 CDP focus emulation，使页面在后台或失焦时仍按聚焦状态运行 rAF/动画。页面由 MCP server 进程持有，MCP 断开时关闭；若过程中自动拉起过桌面客户端，也会一并关闭。

## Skill 安装

```bash
siyuan-devtools install --skills            # 安装到当前项目 .agents/skills/siyuan-devtools
siyuan-devtools install --skills --global   # 安装到 ~/.agents/skills/siyuan-devtools
siyuan-devtools install --skills --check    # 校验版本与文件摘要
```

安装会复制整个 `skills/siyuan-devtools/`（入口 `SKILL.md` + `references/`），并写 `.installed.json`（版本、文件列表、sha256）。

## 开发

```bash
pnpm install
pnpm run check                            # type-check + vitest（源码/协议测试）
pnpm run test:smoke                       # 先 build，再跑构建产物冒烟（MCP 握手 + CLI）
node scripts/electron-smoke.mjs           # 桌面端 launch 冒烟（需先关闭已有客户端）
node scripts/electron-attach-smoke.mjs    # 桌面端 attach 冒烟（自带临时客户端）
node scripts/mcp-smoke.mjs                # browser 模式冒烟（需思源内核 + Chrome）
```

结构：

```
src/bin/                     入口：siyuan-devtools-mcp（stdio MCP）与 siyuan-devtools（skill 安装）
src/index.ts                 createSiyuanMcpServer / stdio 启动与清理
src/McpContext.ts            浏览器/桌面端连接、隔离上下文、页面注册表、选中页与任务调度
src/McpPage.ts               单页状态与操作：console 收集、设备模拟、快照、交互、截图、等待
src/collectors/PageCollector.ts  页面事件收集器（PageCollector / ConsoleCollector）
src/McpResponse.ts           MCP 返回结果与错误码归一化
src/ToolHandler.ts           统一工具执行包装（异常归一化、JSON 序列化）
src/PageScripts.ts           在页面里执行的函数（就绪、落定、主题、快照、样式读取、等待文本）
src/types.ts                 工具参数、页面信息与结果类型
src/tools/                   工具定义：按领域拆分为 pages / snapshot / input / css / script /
                             screenshot / emulation / console，tools.ts 聚合注册
src/config/                  桌面端发现（electron）、目标与前端、设备、视口、URL、浏览器显示配置
src/utils/                   错误类型、TaskRunner 任务队列与通用工具
src/skills/install.ts        skill 安装/校验
src/version.ts               包根目录与版本号
tests/smoke/                 构建产物 Vitest 冒烟（pnpm run test:smoke）
```