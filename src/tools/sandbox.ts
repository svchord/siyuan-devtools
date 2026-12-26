/** 沙盒工作空间工具：派生临时工作空间并启动独立内核，构建 watch 由调用方管理。 */
import { z } from 'zod';
import { MUTATING } from './categories.ts';
import { defineTool, type AnyToolDefinition } from './ToolDefinition.ts';

export const sandboxStartSchema = {
  worktree: z.string().min(1).optional().describe('git worktree 路径（推断包信息与运行 watch 目录）'),
  sourceWorkspace: z.string().min(1).optional().describe('配置来源工作空间（默认思源上次工作空间）'),
  kind: z.enum(['theme', 'plugin']).optional().describe('开发类型（缺省按 public/ 清单推断）'),
  packageName: z.string().min(1).optional().describe('开发包目录名，必须与 worktree 的 public 清单 name 一致'),
  notebookIds: z.array(z.string().min(1)).optional().describe('复制的笔记本 ID（默认挑最小 1 个非加密本，[] 不复制）'),
  linkAssets: z.boolean().optional().describe('可写共享源 data/assets，默认 false，写入会修改源工作空间'),
  linkDirs: z.array(z.string().min(1)).optional().describe('可写共享额外 data 子目录，不允许笔记本、assets 等保留目录'),
  minimal: z.boolean().optional().describe('只派生语言与外观，不复制笔记、插件或主题，不允许共享目录'),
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
      '派生临时工作空间并启动独立思源内核。默认复制背景包，开发和附件目录留空。复制上限 512 MiB。返回 sandboxId、frontendUrl、env 与 watchCommand。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager, options) => await manager.sandboxStart(args, options?.signal),
  }),
  defineTool(sandboxStopSchema)({
    name: 'sandbox_stop',
    title: 'Stop shadow workspace sandbox',
    description: '请先自行停止 watch。按 sandboxId 关闭所属页面，确认内核退出后删除目录。cleanupPending 为 true 时用同一 ID 重试。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager) => await manager.sandboxStop(args.sandboxId),
  }),
];
