/** 真实桌面客户端生命周期工具：显式启动/连接思源桌面端（schema 在 ./schemas/pages.ts）。 */
import { MUTATING } from './categories.ts';
import { defineTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { launchClientSchema } from './schemas/pages.ts';

export const clientTools = [
  defineTool(launchClientSchema)({
    name: 'launch_client',
    title: 'Launch or attach SiYuan desktop client',
    description: '幂等启动或 attach 思源桌面端并返回主窗口 page 与 kernelUrl；核实 workspace。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager) => await manager.launchClient(args),
  }),
] satisfies AnyToolDefinition[];
