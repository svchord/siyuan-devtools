/** 沙盒工作空间工具的纯 zod schema 叶层。 */
import { z } from 'zod';
import type { SchemaArgs } from './shared.ts';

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

export type SandboxStartArgs = SchemaArgs<typeof sandboxStartSchema>;
export type SandboxStopArgs = SchemaArgs<typeof sandboxStopSchema>;
