# AGENTS.md — siyuan-devtools

仓库级跨 agent 约定；与用户当前指令冲突时以用户指令为准。

## Orca 多 Agent 编排

- **主 agent（Codex）**：负责架构与接口设计、需求取舍、任务拆分/派发、回答 worker 问题、审查真实 diff 与测试证据、集成和最终验收；不把架构决策交给 worker。
- **子 agent**：固定用 Orca 的 `dsh`（DeepSeek Harness）。只做拆分后的有界任务，不嵌套子 agent，不改范围外文件。
- **协议来源**：命令和 worker 合约以 `orca skills get orchestration --full` 和 dispatch preamble 为准；不要用 Codex 内置 subagent 冒充 Orca worker。派发用 `--agent dsh`、`--environment local`，默认 `--worktree current`；派发后结束回合，不轮询。
- **并行与整合**：独立任务按 3–4 个一批启动；并行写代码必须划分不相交的文件所有权。`new-child` 只在用户要求或确有写入冲突时用（它不包含未提交改动）。提交、tag、push、PR 和最终汇报由主 agent 负责；收到 `worker_done` 后以真实 diff/检查结果验收，不直接当成功。

## 子 agent 补充规则

- 收到 dispatch preamble（Task ID / Dispatch ID）时按 preamble 执行并按它回报；需要改共享接口/依赖/范围外文件先 `ask`。
- 没有 preamble/Task ID 时按普通用户任务处理并直接回复，不调用编排生命周期命令。

## 项目约定

面向 agent 的思源前端 MCP server / daemon CLI，工具面参考 Chrome DevTools MCP（小工具、`pageId` 路由、语义摘要/JSON、重资产给路径）。

- 使用 `pnpm`（Node >= 22.18）；改代码后跑 `pnpm run check`，涉及构建入口/MCP 握手/CLI 再跑 `pnpm run test:smoke`；真实思源/Chrome 不可用时说明未验证，不假装跑过。
- 架构边界：工具 schema 在 `src/tools/` 并派生 CLI 参数；页面渲染级 target 差异（视口/设备模拟、截图、焦点模拟与 bringToFront）放 `src/drivers/PageDriver.ts`，窗口采纳/新建/关闭语义差异由 `src/McpContext.ts`、`src/BrowserManager.ts` 显式处理；快照引用留在 Node 侧 `src/SnapshotStore.ts`（uid 句柄不存页面 window；CDP 桥接临时 global 必须在返回前清理）；改工具面时同步 `skills/siyuan-devtools/` 和 `README.md`。
- 提交遵循 Conventional Commits（commitlint + husky，header <= 100，不 `--no-verify`）；保护工作区已有未提交改动，禁止 `git reset --hard`、`git checkout -- .`、`git clean -fd` 等破坏性操作，只改任务范围内文件。

更多结构与命令见 `README.md`。
