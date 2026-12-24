/** 沙盒工作空间工具：派生配置一致的影子工作空间并拉起独立内核；不托管构建 watch。 */
import { z } from 'zod';
import { MUTATING } from './categories.ts';
import { defineTool, type AnyToolDefinition } from './ToolDefinition.ts';

export const sandboxStartSchema = {
  worktree: z.string().min(1).optional().describe('git worktree 路径（推断包信息与运行 watch 目录）'),
  sourceWorkspace: z.string().min(1).optional().describe('配置来源工作空间（默认思源上次工作空间）'),
  kind: z.enum(['theme', 'plugin']).optional().describe('开发类型（缺省按 public/ 清单推断）'),
  packageName: z.string().min(1).optional().describe('开发包目录名（缺省读清单 name）'),
  notebookIds: z.array(z.string().min(1)).optional().describe('复制的笔记本 ID（默认挑最小 1 个非加密本）'),
  linkAssets: z.boolean().optional().describe('链接 data/assets（默认 true；测上传传 false）'),
  linkDirs: z.array(z.string().min(1)).optional().describe('额外链接的 data/ 子目录名'),
  kernelPath: z.string().min(1).optional().describe('SiYuan-Kernel 路径（可选，默认自动定位）'),
  timeout: z.number().int().positive().optional().describe('内核就绪超时 ms（默认 60000）'),
};

export const sandboxStopSchema = {
  sandboxId: z.string().min(1).describe('sandbox_start 返回的沙盒 ID'),
};

export const sandboxTools: AnyToolDefinition[] = [
  defineTool(sandboxStartSchema)({
    name: 'sandbox_start',
    title: 'Start shadow workspace sandbox kernel',
    description:
      '派生影子工作空间（复制外观与插件配置、链接背景资源）并拉起独立沙盒内核，返回 frontendUrl、env 与 watchCommand。不启动桌面客户端或 watch。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager) => await manager.sandboxStart(args),
  }),
  defineTool(sandboxStopSchema)({
    name: 'sandbox_stop',
    title: 'Stop shadow workspace sandbox',
    description: '关闭沙盒页面、停止沙盒内核并删除临时沙盒目录（幂等）；不停止子代理自己的 watch。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager) => await manager.sandboxStop(args.sandboxId),
  }),
];
