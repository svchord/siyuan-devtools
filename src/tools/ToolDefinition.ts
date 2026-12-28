/** 工具定义元数据与公共 schema（参考 Chrome DevTools MCP 的 src/tools/ 组织）。 */
import { z, type ZodRawShape } from 'zod';
import type { McpContext } from '../McpContext.ts';
import type { McpPage } from '../McpPage.ts';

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

/**
 * ToolHandler 在调用页面工具之前会把缺省的 pageId 解析为当前选中页（获得执行权之后），
 * 所以 handler 里看到的 pageId 一定是 number（schema 中仍为可选）。
 */
export type ResolvedArgs<Shape extends ZodRawShape> = z.infer<z.ZodObject<Shape>> extends infer T
  ? T extends { pageId?: number | undefined }
    ? Omit<T, 'pageId'> & { pageId: number }
    : T
  : never;

export interface PageToolContext<Args> {
  /** 已解析并注入的目标页面；调用期间仍持有对应队列，目标不会在操作中途切换。 */
  page: McpPage;
  /** 校验并解析后的参数；pageId 已补全为 number。 */
  params: Args;
  signal?: AbortSignal;
}

interface ToolMetadata<Shape extends ZodRawShape> {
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

export interface ContextToolDefinition<Shape extends ZodRawShape = ZodRawShape> extends ToolMetadata<Shape> {
  kind: 'context';
  handler: (args: ResolvedArgs<Shape>, context: McpContext, options?: ToolCallOptions) => Promise<unknown>;
}

export interface PageToolDefinition<Shape extends ZodRawShape = ZodRawShape> extends ToolMetadata<Shape> {
  kind: 'page';
  handler: (context: PageToolContext<ResolvedArgs<Shape>>) => Promise<unknown>;
}

export type ToolDefinition<Shape extends ZodRawShape = ZodRawShape> =
  | ContextToolDefinition<Shape>
  | PageToolDefinition<Shape>;

export type AnyToolDefinition = {
  kind: 'context' | 'page';
  name: string;
  title: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations: ToolAnnotations;
  concurrency: ToolConcurrency;
  blockedByDialog?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (...args: any[]) => Promise<unknown>;
};

type InputContextToolDefinition<Shape extends ZodRawShape> = Omit<
  ContextToolDefinition<Shape>,
  'inputSchema' | 'kind'
>;
type InputPageToolDefinition<Shape extends ZodRawShape> = Omit<
  PageToolDefinition<Shape>,
  'inputSchema' | 'kind'
>;

/** 上下文/生命周期工具：handler 直接拿到 McpContext。 */
export function defineTool<Shape extends ZodRawShape>(inputSchema: Shape) {
  return (definition: InputContextToolDefinition<Shape>): ContextToolDefinition<Shape> => ({
    ...definition,
    kind: 'context',
    inputSchema,
  });
}

type PageInputSchema = ZodRawShape & { pageId: typeof pageIdField };

/** 页面工具：ToolHandler 统一解析 pageId、排队并注入已解析的 McpPage。 */
export function definePageTool<Shape extends PageInputSchema>(inputSchema: Shape) {
  return (definition: InputPageToolDefinition<Shape>): PageToolDefinition<Shape> => ({
    ...definition,
    kind: 'page',
    inputSchema,
  });
}

export const targetFields = {
  uid: z.string().min(1).optional().describe('take_snapshot 的 uid（推荐）'),
  selector: z.string().min(1).optional().describe('CSS 选择器（唯一命中，与 uid 和语义定位互斥）'),
  blockId: z.string().min(1).optional().describe('思源块 ID（data-node-id）'),
  dataType: z.string().min(1).optional().describe('思源 data-type（如 NodeParagraph）'),
  dataSubtype: z.string().min(1).optional().describe('思源 data-subtype（如 h2）'),
};

/** 动作期间原生 JS dialog 的处理策略。 */
export const dialogFields = {
  dialogPolicy: z
    .enum(['dismiss', 'accept'])
    .optional()
    .describe('动作内 JS 弹窗策略（默认 dismiss 取消）'),
  promptText: z.string().optional().describe('accept 时传给 prompt 的文本'),
};

export const targetObject = z.object(targetFields);

/** 页面级工具的 pageId：可省略，缺省使用 select_page 选中的页面。 */
export const pageIdField = z
  .number()
  .int()
  .positive()
  .optional()
  .describe('页面 ID（缺省用选中页）');

/** select_page / close_page 等生命周期工具仍需显式给出 pageId。 */
export const requiredPageIdField = z.number().int().positive().describe('页面 ID，由 list_pages / new_page 返回');

/**
 * 仅供 MCP SDK tools/list 展示的紧凑字段副本：校验规则（type/min/max/enum/optional/strict 等）完全一致，
 * 只去掉重复的字段级 description 元数据（CLI 与 ToolHandler 继续使用上方完整 schema）。
 */
export const compactTargetFields = {
  uid: z.string().min(1).optional(),
  selector: z.string().min(1).optional(),
  blockId: z.string().min(1).optional(),
  dataType: z.string().min(1).optional(),
  dataSubtype: z.string().min(1).optional(),
};

const COMPACT_SCHEMA_MAP = new WeakMap<object, z.ZodType>();

/** 为复合字段（如嵌套 target 对象或对象数组）登记一个同校验规则的紧凑副本，供 compactInputSchema 使用。 */
export function withCompactSchema<T extends z.ZodType>(original: T, compact: T): T {
  COMPACT_SCHEMA_MAP.set(original, compact);
  return original;
}

withCompactSchema(targetObject, z.object(compactTargetFields));

/** 将字段 shape 转为同等校验规则、去掉重复 description 元数据的紧凑 ZodRawShape（仅 MCP 注册处使用）。 */
export function compactInputSchema(shape: ZodRawShape): ZodRawShape {
  const out: Record<string, z.ZodType> = {};
  for (const [key, rawSchema] of Object.entries(shape)) {
    const schema = rawSchema as z.ZodType;
    const registered = COMPACT_SCHEMA_MAP.get(schema);
    out[key] = registered ?? schema.meta({ description: undefined });
  }
  return out as ZodRawShape;
}
