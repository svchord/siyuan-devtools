# siyuan-devtools

面向 agent 的**思源前端 MCP server**：默认连接/启动真实思源桌面客户端（Electron），也支持用 Chrome + `playwright-core` 打开思源前端页面；提供细粒度的页面、交互、样式读取、脚本、截图与设备模拟工具。

工具面参考 [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)：工具小而确定、用 `pageId` 路由页面、优先返回语义摘要 / JSON、重资产优先给路径。

## 配置 MCP 客户端

发布包提供三个 bin（其中 `siyuan-devtools` 与 `siyuan-devtools-mcp` 指向同一个 MCP server 入口）：

- `siyuan-devtools` / `siyuan-devtools-mcp`：MCP server（stdio），浏览器 / 桌面客户端会话由该进程持有。包名 bin 指向 MCP，因此 `npx -y siyuan-devtools@latest` 可直接启动，不需要 `-p` 或单独指定 bin 名。
- `siyuan-devtools-cli`：安装 / 校验 skill（`install --skills`）。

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

也可以继续显式指定 bin（兼容旧配置）：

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

全局安装后直接运行 `siyuan-devtools`、`siyuan-devtools-mcp` 或 `node dist/bin/siyuan-devtools-mcp.js` 均可。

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

## CLI 参数

启动参数参考 `chrome-devtools-mcp`，使用 `yargs` 解析；`--help` 可查看完整列表。优先级为 **CLI > `--config` JSON 配置文件 > 环境变量 > 默认值**：

| 参数 | 说明 |
|---|---|
| `--target electron\|browser` | `new_page` 的默认目标（默认 `electron`） |
| `--headless` / `--no-headless` | Chrome 是否无头；默认有头（`--no-headless` 可覆盖 `SIYUAN_DEVTOOLS_HEADED=0`） |
| `--port <port>` | 思源内核端口（默认 `6806`） |
| `--url <url>` | browser 页面默认前端 URL；不可达时不自动拉起桌面端 |
| `--viewport <宽x高>` | browser 新页面默认视口，如 `390x844` |
| `--workspace <dir>` | 自动拉起桌面端时使用的工作空间 |
| `--electron-path <file>` | SiYuan 桌面客户端可执行文件路径 |
| `--electron-port <port>` / `--electron-cdp-url <url>` | 连接已有桌面端的调试端口 / CDP 地址（CLI URL 优先于端口） |
| `--browser-channel <name>` | Playwright Chromium channel（默认 `chrome`） |
| `--allow-insecure` | 允许非 loopback 的明文 HTTP URL |
| `--log-file <file>` | 将诊断日志追加写入文件（stdout 仍只保留 JSON-RPC） |
| `--config <file>` | JSON 配置文件路径；文件字段使用同名 camelCase 键（如 `logFile`） |

配置文件示例：

```json
{
  "target": "browser",
  "headless": true,
  "port": 6806,
  "viewport": "390x844",
  "logFile": "./siyuan-devtools.log"
}
```

未知命令行参数会向 stderr 输出警告但不会阻止启动；非法 JSON 配置、错误字段类型或未知配置键会直接报错退出。启动与退出生命周期监听 stdin `end`/`close`、`SIGINT`/`SIGTERM`/`SIGHUP`，清理卡住时 5 秒后强制退出。

## 环境变量

环境变量仍可作为默认值使用，CLI 参数与配置文件优先：

| 变量 | 默认 | 说明 |
|---|---|---|
| `SIYUAN_DEVTOOLS_TARGET` | `electron` | 默认目标；`--target` 优先 |
| `SIYUAN_DEVTOOLS_ELECTRON_PATH` | 自动查找 | 思源桌面端可执行文件路径（`--electron-path` 优先） |
| `SIYUAN_DEVTOOLS_ELECTRON_CDP_URL` | 未设置 | 显式指定桌面端 CDP 地址；显式配置失败会直接报错 |
| `SIYUAN_DEVTOOLS_ELECTRON_PORT` | `9222`（仅探测） | 显式指定桌面端 CDP 端口；未设置时只探测默认 9222 |
| `SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE` | 自动探测（思源上次工作空间） | 自动拉起桌面端的工作空间；`--workspace` / `new_page(workspace)` 优先 |
| `SIYUAN_PORT` | `6806` | browser 模式下思源端口；显式设置后不可达时不会自动拉起桌面端（`--port` 优先） |
| `SIYUAN_DEVTOOLS_HEADED` | 有头（显示窗口） | 设为 `0` / `false` / `no` / `off` 时浏览器改用 headless；`--headless` / `--no-headless` 优先 |
| `SIYUAN_DEVTOOLS_BROWSER_CHANNEL` | `chrome` | Playwright 浏览器 channel（`--browser-channel` 优先） |
| `SIYUAN_DEVTOOLS_ALLOW_INSECURE` | 未设置 | 设为 `1` 允许非 loopback 的明文 HTTP URL（`--allow-insecure` 优先） |
| `SIYUAN_DEVTOOLS_LOG_FILE` | 未设置 | 诊断日志文件（`--log-file` 优先） |
| `SIYUAN_DEVTOOLS_CONFIG` | 未设置 | JSON 配置文件路径（`--config` 优先） |

electron 两种模式的生命周期：

- **launch**：没有已有客户端时由 MCP 启动；默认从 `~/.config/siyuan/workspace.json` 取最后一个仍存在的工作空间并传 `--workspace`，同时传 `--port`。显式 `workspace` 或环境变量优先。关闭 MCP 或 `close` 时关闭本次启动的桌面端，不删除工作空间。
- **attach**：连接已开启远程调试端口的客户端；`close_page` 只解除跟踪、不关闭窗口，MCP 断开时也不会关闭用户客户端。

browser 模式默认以有头 Chrome 打开思源前端；页面通过常驻 CDP 会话做视口/设备模拟与截图，`take_screenshot` 不会重置移动端模拟，并开启 CDP focus emulation，使页面在后台或失焦时仍按聚焦状态运行 rAF/动画。页面由 MCP server 进程持有，MCP 断开时关闭；若过程中自动拉起过桌面客户端，也会一并关闭。

## Skill 安装

```bash
siyuan-devtools-cli install --skills            # 安装到当前项目 .agents/skills/siyuan-devtools
siyuan-devtools-cli install --skills --global   # 安装到 ~/.agents/skills/siyuan-devtools
siyuan-devtools-cli install --skills --check    # 校验版本与文件摘要
```

兼容旧用法：`siyuan-devtools install --skills`（包名 bin 也能识别 `install` 子命令）。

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
src/bin/                     入口：siyuan-devtools-mcp（同时作为包名 bin）与 siyuan-devtools-cli（skill 安装）
src/cli.ts                   siyuan-devtools-cli 实现（install --skills）
src/index.ts                 createSiyuanMcpServer / stdio 启动、日志与退出清理
src/McpContext.ts            浏览器/桌面端连接、隔离上下文、页面注册表、选中页与任务调度
src/McpPage.ts               单页状态与操作：console 收集、设备模拟、快照、交互、截图、等待
src/collectors/PageCollector.ts  页面事件收集器（PageCollector / ConsoleCollector）
src/McpResponse.ts           MCP 返回结果与错误码归一化
src/ToolHandler.ts           统一工具执行包装（异常归一化、JSON 序列化）
src/PageScripts.ts           在页面里执行的函数（就绪、落定、主题、快照、样式读取、等待文本）
src/types.ts                 工具参数、页面信息与结果类型
src/tools/                   工具定义：按领域拆分为 pages / snapshot / input / css / script /
                             screenshot / emulation / console，tools.ts 聚合注册
src/config/                  桌面端发现（electron）、目标与前端、设备、视口、URL、浏览器显示配置；
                             mcp-options / ConfigParser / ServerConfig 负责 CLI、配置文件与环境变量解析
src/utils/                   错误类型、TaskRunner 任务队列、诊断日志与通用工具
src/skills/install.ts        skill 安装/校验
src/version.ts               包根目录与版本号
tests/smoke/                 构建产物 Vitest 冒烟（pnpm run test:smoke）
```