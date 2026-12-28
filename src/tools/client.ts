/** 真实桌面客户端生命周期工具：显式启动/连接思源桌面端（与 new_page 的纯页面打开解耦）。 */
import { z } from 'zod';
import { MUTATING } from './categories.ts';
import { defineTool, type AnyToolDefinition } from './ToolDefinition.ts';

export const launchClientSchema = {
  workspace: z.string().min(1).optional().describe('期望工作空间。不符报 WORKSPACE_MISMATCH，无法核实报 WORKSPACE_UNVERIFIED'),
  timeout: z.number().int().positive().optional().describe('超时 ms（默认 20000）'),
};

export const clientTools: AnyToolDefinition[] = [
  defineTool(launchClientSchema)({
    name: 'launch_client',
    title: 'Launch or attach SiYuan desktop client',
    description: '幂等启动或 attach 思源桌面端并返回主窗口 page 与 kernelUrl；核实 workspace。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager) => await manager.launchClient(args),
  }),
];
