/** 工具定义元数据与公共 schema（参考 Chrome DevTools MCP 的 src/tools/ 组织）。 */
import { z, type ZodRawShape } from 'zod';
import type { BrowserManager } from '../BrowserManager.ts';

export type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
};

export interface ToolDefinition<Shape extends ZodRawShape = ZodRawShape> {
  name: string;
  title: string;
  description: string;
  inputSchema: Shape;
  annotations: ToolAnnotations;
  handler: (args: z.infer<z.ZodObject<Shape>>, manager: BrowserManager) => Promise<unknown>;
}

export type AnyToolDefinition = {
  name: string;
  title: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations: ToolAnnotations;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, manager: BrowserManager) => Promise<unknown>;
};

/** 先传 inputSchema，返回的工厂函数让 handler 的 args 获得精确推断。 */
export function defineTool<Shape extends ZodRawShape>(inputSchema: Shape) {
  return (definition: Omit<ToolDefinition<Shape>, 'inputSchema'>): ToolDefinition<Shape> => ({
    ...definition,
    inputSchema,
  });
}

export const targetFields = {
  uid: z.string().min(1).optional().describe('take_snapshot 返回的元素 uid（推荐）'),
  selector: z.string().min(1).optional().describe('CSS 选择器；与 uid 二选一，要求唯一命中'),
};

export const targetObject = z.object({
  uid: z.string().min(1).optional().describe('take_snapshot 返回的元素 uid'),
  selector: z.string().min(1).optional().describe('CSS 选择器；与 uid 二选一'),
});

export const pageIdField = z.number().int().positive().describe('页面 ID，由 list_pages / new_page 返回');