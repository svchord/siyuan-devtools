/** 沙盒工作空间工具（schema 在 ./schemas/sandbox.ts）。 */
import { MUTATING } from './categories.ts';
import { defineTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { sandboxStartSchema, sandboxStopSchema } from './schemas/sandbox.ts';

export const sandboxTools = [
  defineTool(sandboxStartSchema)({
    name: 'sandbox_start',
    title: 'Start shadow workspace sandbox kernel',
    description: '派生独立临时工作空间并启动沙盒内核；minimal:true 只派生语言外观，linkAssets/linkDirs 可写共享源目录。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager, options) => await manager.sandboxStart(args, options?.signal),
  }),
  defineTool(sandboxStopSchema)({
    name: 'sandbox_stop',
    title: 'Stop shadow workspace sandbox',
    description: '按 sandboxId 关页面、停内核并删目录（先停自己的 watch）；cleanupPending:true 用原 ID 重试。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager) => await manager.sandboxStop(args.sandboxId),
  }),
] satisfies AnyToolDefinition[];
