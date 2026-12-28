/**
 * 工具定义元数据与 handler 参数绑定（schema 本体与字段说明在 ./schemas/ 叶层模块，本文件只依赖类型并绑定运行时调用）。
 * defineTool / definePageTool 保留逐工具入参推导，注册表统一用 kind 判别联合 AnyToolDefinition。
 */
import type { ZodRawShape } from 'zod';
import type { McpContext } from '../McpContext.ts';
import type { McpPage } from '../McpPage.ts';
import type { PageInput, SchemaArgs, pageIdField } from './schemas/shared.ts';

export type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
};

/**
 * 工具调用使用的任务队列，语义与 Chrome DevTools MCP 对齐：
 * - exclusive：全局队列，等待所有页面任务并独占执行（页面注册表/生命周期/共享资源操作）
 * - page：按 pageId 串行，不同页面可并行；省略 pageId 时走上下文队列并在获得执行权后解析选中页
 * - none：不进入队列（只用于确认无竞态的独立读取）
 */
export type ToolConcurrency = 'exclusive' | 'page' | 'none';

export interface ToolCallOptions {
  signal?: AbortSignal;
  /** 协议路径（MCP SDK）已按同一份 strict schema 校验并解析过参数，避免重复执行 transform。 */
  validated?: boolean;
}

export interface PageToolContext<Args> {
  /** 已解析并注入的目标页面；调用期间仍持有对应队列，目标不会在操作中途切换。 */
  page: McpPage;
  /** 校验并解析后的参数；pageId 已补全为 number。 */
  params: Args;
  signal?: AbortSignal;
}

type ContextHandler<Args> = (args: Args, context: McpContext, options?: ToolCallOptions) => Promise<unknown>;
type PageHandler<Args> = (call: PageToolContext<Args>) => Promise<unknown>;

export interface ToolMetadata<Shape extends ZodRawShape = ZodRawShape> {
  name: string;
  title: string;
  description: string;
  inputSchema: Shape;
  annotations: ToolAnnotations;
  /** 并发策略需要每个工具显式声明，不由 schema 推断。 */
  concurrency: ToolConcurrency;
  /** 访问页面 JS/DOM/渲染的工具在存在 pending 弹窗时提前报 DIALOG_OPEN，避免渲染主线程被模态框卡住。 */
  blockedByDialog?: boolean;
}

type ToolShapeWith<Kind extends 'context' | 'page', Handler, Shape extends ZodRawShape> = ToolMetadata<Shape> & {
  kind: Kind;
  handler: Handler;
};

/** 注册表中的上下文工具：handler 接收校验后的普通参数对象（不自动注入 pageId）。 */
export type RegisteredContextTool = ToolShapeWith<'context', ContextHandler<Record<string, unknown>>, ZodRawShape>;

/** 注册表中的页面工具：handler 接收已注入 page 与补齐数值 pageId 的调用上下文。 */
export type RegisteredPageTool = ToolShapeWith<
  'page',
  PageHandler<Record<string, unknown> & { pageId: number }>,
  ZodRawShape
>;

export type AnyToolDefinition = RegisteredContextTool | RegisteredPageTool;

type InputContextToolDefinition<Shape extends ZodRawShape> = Omit<
  ToolShapeWith<'context', ContextHandler<SchemaArgs<Shape>>, Shape>,
  'inputSchema' | 'kind'
>;
type InputPageToolDefinition<Shape extends ZodRawShape> = Omit<
  ToolShapeWith<'page', PageHandler<PageInput<Shape> & { pageId: number }>, Shape>,
  'inputSchema' | 'kind'
>;

/** 上下文/生命周期工具：handler 直接拿到 McpContext，args 按 SchemaArgs<Shape> 推导（空 shape 即 {}）。 */
export function defineTool<Shape extends ZodRawShape>(inputSchema: Shape) {
  return (definition: InputContextToolDefinition<Shape>): RegisteredContextTool => {
    const handler = (
      args: Record<string, unknown>,
      context: McpContext,
      options?: ToolCallOptions
    ): Promise<unknown> => {
      // 参数已由 ToolHandler safeParse 或 MCP SDK 同一 strict schema 校验通过；仅此处单次局部断言收窄到推导类型。
      const typedArgs = args as SchemaArgs<Shape>;
      return definition.handler(typedArgs, context, options);
    };
    return { ...definition, kind: 'context', inputSchema, handler };
  };
}

type PageInputSchema = ZodRawShape & { pageId: typeof pageIdField };

/** 页面工具：ToolHandler 统一解析 pageId、排队并注入已解析的 McpPage，params 为 PageInput<Shape> & { pageId: number }。 */
export function definePageTool<Shape extends PageInputSchema>(inputSchema: Shape) {
  return (definition: InputPageToolDefinition<Shape>): RegisteredPageTool => {
    const handler = (call: PageToolContext<Record<string, unknown> & { pageId: number }>): Promise<unknown> => {
      // 参数已由 ToolHandler safeParse 或 MCP SDK 校验，且 ToolHandler 已把 pageId 补成 number；仅此处单次局部断言收窄。
      const params = call.params as PageInput<Shape> & { pageId: number };
      return definition.handler({
        page: call.page,
        params,
        ...(call.signal ? { signal: call.signal } : {}),
      });
    };
    return { ...definition, kind: 'page', inputSchema, handler };
  };
}
