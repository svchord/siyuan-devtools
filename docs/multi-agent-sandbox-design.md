# 多 Agent 并发与沙盒工作空间

这份设计记录说明当前实现和验收边界。调用示例见 [README](../README.md#沙盒与多-agent-并发)，参数和错误码见 [工具参考](../skills/siyuan-devtools/references/tools.md)。早期方案和估算保留在 Git 历史的 `14f25e0` 版本中。

## 为什么按内核隔离

思源会把 `reloadUI`、主题切换、插件启停等事件广播给同一内核的多个页面。新建 Chrome 上下文只能分开浏览器的 Cookie 和存储，无法分开这些广播。并行构建还需要独立安装目录，否则两个 watch 会覆盖同一个包。

每个并行开发任务拥有自己的 worktree、临时工作空间、内核端口和构建进程。推荐每个任务单独启动 stdio MCP，加 `--sandbox-only`。一个 MCP 也可管理多个沙盒，此时必须显式使用各自的 `frontendUrl` 和 `pageId`。`uid` 仅在所属进程、页面和快照代次内有效。桌面验收由主进程在合并后串行执行。

## 职责边界

| 模块 | 负责的工作 |
|---|---|
| `src/tools/sandbox.ts` | 定义 MCP 输入与并发策略，CLI 从 schema 派生参数，传递取消信号 |
| `src/sandbox/package.ts` | 校验目录名，检查显式参数与 worktree 清单是否一致 |
| `src/sandbox/workspace.ts` | 判定哪些目录复制、留空或显式共享，筛选笔记本，清理派生配置 |
| `src/sandbox/SandboxManager.ts` | 分配端口，启动和登记子进程，校验就绪，处理取消、回滚与停止 |
| `src/kernel.ts` | 处理内核 HTTP 请求、业务码、超时信号和工作空间路径比较 |
| `src/McpContext.ts` | 协调沙盒启停、页面 ID/任务队列、沙盒页面关闭与桌面主窗口采纳 |
| `src/sandbox/SandboxRouter.ts` | 负责默认 target/URL 路由、页面 sandboxId 归属（含 opener 继承）与受限 URL 校验 |
| `src/page/PageDiscovery.ts` | 负责页面/窗口自动发现监听与去重、popup 受控注册与发现后的后台初始化编排 |
| `src/BrowserManager.ts` | 管理 Chrome、Electron 连接、启动和附加，核实桌面工作空间 |
| 调用方 | 在自己的 worktree 中运行、观察并停止 watch |

## 数据与写入

1. 启动前从 `public/theme.json` 或 `public/plugin.json` 推断开发包。两者同时存在时指定类型。自定义 `publicDir` 由调用方核对，清单名称变更后应重建沙盒。
2. 在临时根目录下独立创建 `ws`、`home`、`kernel.log` 与 `owner.json`。开发目录先建为私有实目录，再按文件系统实际语义排除同名背景包。Windows 的大小写别名也不能成为指向源目录的联接。
3. 外观资源、背景包、插件配置、表情和选中的笔记本按实文件复制，内部链接及特殊文件跳过。指向外部 `conf` 的链接可能使语言包请求返回 403。复制文件总量超过 512 MiB 时中止并回滚。`minimal:true` 只派生语言、外观及其资源。
4. 默认清空访问授权码，禁用同步，移除账号、仓库、API 和布局字段。普通模式仍可能含插件数据、配置和笔记。敏感环境使用专门的测试源。内核子进程只继承系统运行所需的一组环境变量。
5. 附件目录默认留空。普通模式下 `linkAssets:true` 或 `linkDirs` 显式请求的链接是可写的，修改会落到源目录。笔记本及沙盒管理的保留目录不能通过 `linkDirs` 共享。建链失败直接报错，不隐式复制大型资源。
6. `--sandbox-only` 拒绝开发进程通过工具启动或连接桌面端、选择其他内核 URL、共享可写目录。该选项用于减少误操作，无法限制任意脚本、插件、重定向、网络或宿主文件系统权限。仅运行可信代码。内核程序路径在服务启动时配置。

## 就绪、路由和恢复

- `SiYuan-Kernel serve` 使用独立的 `--workspace`、`--home-dir`、`--port`、`--wd`、`--fixed-port=false` 与空授权码。端口分配后仍可能被抢占。只有子进程仍存活且 `getWorkspaceInfo` 返回预期路径时才发布沙盒。
- 启动中的记录不参与路由。取消、日志创建失败、spawn 失败、就绪失败均进入同一回滚路径。未核实归属时跳过 HTTP 退出，只处理本次创建的进程。
- 路由与归属由 `SandboxRouter` 统一负责：按创建时的沙盒 ID 登记页面，弹出页发现时优先继承 opener 的沙盒 ID。导航后保持原归属。多个候选内核（或同时存在已核实桌面 origin 与单个沙盒）要求指定地址，最后一个沙盒退出后不会自动转向配置端口。只在当前主窗口集合内选择桌面页面；新窗口/弹出页的自动发现去重、后台初始化与关闭后不再采纳由 `PageDiscovery` 处理，桌面 `close_page` 解除跟踪后不再自动注册回来。
- 主文档导航使旧快照失效。显式导航和 `load` 共享一次外观回放。外部 `reloadUI` 触发的新文档就绪后，仅重放调用方提交的主题和密度设置。
- `vite-plugin-siyuan` 从 `SIYUAN_PORT`、`SIYUAN_THEME_DIR`、`SIYUAN_PLUGIN_DIR` 获取部署目标。由调用方在 worktree 中启动并观察 watch，首轮等待“会话就绪”。**收尾先停 watch**，防止旧进程重建目录或将请求发给复用端口的新内核。

## 停止与失败处理

1. 停止请求按 ID 合并。关闭属于该沙盒的 Chrome 页面，允许关闭最后一页。即使关页超时也要继续回收内核。
2. 已核实过的内核在退出前重新检查子进程状态和工作空间。HTTP 请求拒绝重定向，退出接口发送 JSON `{}` 并检查 HTTP 与业务码。确认退出以子进程事件或退出状态为准。
3. 正常退出超时或归属无法确认时，对持有的子进程树执行有时限的终止操作。进程仍活着时，保留目录和记录。已退出但目录忙时，保留路径、警告与重试记录。
4. `cleanupPending:true` 表示本会话仍可按原 ID 重试。`stopped:false` 且 `cleanupPending:true` 时不要手工删除目录。已完成回收的 ID 返回 `alreadyStopped:true`。
5. stdio 和 daemon 关闭时取消在途启动，再并行回收。服务总退出时限为 15 秒，daemon 客户端额外留出一秒。超时强制退出、断电等情况仍可能留下目录。排查时比对 `owner.json`、进程和工作空间，不能仅凭端口或旧 PID 判断归属。

## 验收

- `pnpm run check` 覆盖源目录写入隔离、参数冲突、取消、端口复用、退出重试、页面归属、外观、弹窗、CDP 句柄与缓存预算。
- `pnpm run test:smoke` 验证构建后的 stdio、CLI 和真实子进程。假内核要求合法的 JSON 退出请求。
- `pnpm run test:e2e` 在真实 Chrome 中运行本地夹具。检查慢速一次性 URL、弹窗恢复、无障碍子树和样式查询。
- 构建后执行 `node scripts/mcp-smoke.mjs --scenario sandbox`。使用临时源工作空间打开两个真实内核及不同外观的 Chrome 页面。对 A 广播 `reloadUI`，比较两页 `performance.timeOrigin` 和主题，再逐个停止，确认另一页仍可用、源数据未变、目录已清理。无需启动 Vite 或桌面端。
