/** 工具定义元数据与公共 schema（参考 Chrome DevTools MCP 的 src/tools/ 组织）。 */
import { z, type ZodRawShape } from 'zod';
import type { McpContext } from '../McpContext.ts';

export type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
};

/**
 * 工具调用使用的任务队列，语义与 Chrome DevTools MCP 对齐：
 * - exclusive：全局队列，等待所有页面任务并独占执行（页面注册表/生命周期操作）
 * - page：按 pageId 串行，不同页面可并行
 * - none：不进入队列
 */
export type ToolConcurrency = 'exclusive' | 'page' | 'none';

export interface ToolCallOptions {
  signal?: AbortSignal;
}

/**
 * ToolHandler 在调用 handler 之前会把缺省的 pageId 解析为当前选中页，
 * 所以 handler 里看到的 pageId 一定是 number（schema 中仍为可选）。
 */
export type ResolvedArgs<Shape extends ZodRawShape> = z.infer<z.ZodObject<Shape>> extends infer T
  ? T extends { pageId?: number | undefined }
    ? Omit<T, 'pageId'> & { pageId: number }
    : T
  : never;

export interface ToolDefinition<Shape extends ZodRawShape = ZodRawShape> {
  name: string;
  title: string;
  description: string;
  inputSchema: Shape;
  annotations: ToolAnnotations;
  concurrency: ToolConcurrency;
  handler: (args: ResolvedArgs<Shape>, context: McpContext, options?: ToolCallOptions) => Promise<unknown>;
}

export type AnyToolDefinition = {
  name: string;
  title: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations: ToolAnnotations;
  concurrency: ToolConcurrency;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, context: McpContext, options?: ToolCallOptions) => Promise<unknown>;
};

type InputToolDefinition<Shape extends ZodRawShape> = Omit<
  ToolDefinition<Shape>,
  'inputSchema' | 'concurrency'
> & {
  concurrency?: ToolConcurrency;
};

/** 先传 inputSchema，返回的工厂函数让 handler 的 args 获得精确推断。 */
export function defineTool<Shape extends ZodRawShape>(inputSchema: Shape) {
  return (definition: InputToolDefinition<Shape>): ToolDefinition<Shape> => ({
    ...definition,
    inputSchema,
    concurrency: definition.concurrency ?? ('pageId' in inputSchema ? 'page' : 'exclusive'),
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

/** 页面级工具的 pageId：可省略，缺省使用 select_page 选中的页面。 */
export const pageIdField = z
  .number()
  .int()
  .positive()
  .optional()
  .describe('页面 ID，由 list_pages / new_page 返回；省略时使用当前选中页（select_page）');

/** select_page / close_page 等生命周期工具仍需显式给出 pageId。 */
export const requiredPageIdField = z.number().int().positive().describe('页面 ID，由 list_pages / new_page 返回');
