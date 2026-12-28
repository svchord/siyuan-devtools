/**
 * 工具 schema 叶层共享字段与类型推导工具：只依赖 zod，不依赖 ToolDefinition、页面、context 或 handler。
 * 供各领域 schema 组合复用，并由 compactInputSchema 为 MCP tools/list 提供同校验规则的紧凑副本。
 */
import { z, type ZodRawShape } from 'zod';

function maybeDescribe<S extends z.ZodType>(schema: S, description: string, compact: boolean): S {
  return compact ? schema : schema.describe(description);
}

/** 五字段目标对象：compact 仅省略字段描述，结构与校验（含 strict）完全一致。 */
export function makeTarget(compact: boolean) {
  return z.strictObject({
    uid: maybeDescribe(z.string().min(1).optional(), 'take_snapshot 的 uid（推荐）', compact),
    selector: maybeDescribe(z.string().min(1).optional(), 'CSS 选择器（唯一命中，与 uid 和语义定位互斥）', compact),
    blockId: maybeDescribe(z.string().min(1).optional(), '思源块 ID（data-node-id）', compact),
    dataType: maybeDescribe(z.string().min(1).optional(), '思源 data-type（如 NodeParagraph）', compact),
    dataSubtype: maybeDescribe(z.string().min(1).optional(), '思源 data-subtype（如 h2）', compact),
  });
}

export const targetObject = makeTarget(false);
export const targetObjectCompact = makeTarget(true);
export const targetFields = targetObject.shape;

export type Target = z.infer<typeof targetObject>;

/** 动作期间原生 JS dialog 的处理策略字段。 */
export const dialogFields = {
  dialogPolicy: z
    .enum(['dismiss', 'accept'])
    .optional()
    .describe('动作内 JS 弹窗策略（默认 dismiss 取消）'),
  promptText: z.string().optional().describe('accept 时传给 prompt 的文本'),
};

export type DialogFieldsArgs = z.infer<z.ZodObject<typeof dialogFields>>;

/** 页面级工具的 pageId：可省略，缺省使用 select_page 选中的页面。 */
export const pageIdField = z
  .number()
  .int()
  .positive()
  .optional()
  .describe('页面 ID（缺省用选中页）');

/** select_page / close_page 等生命周期工具仍需显式给出 pageId。 */
export const requiredPageIdField = z.number().int().positive().describe('页面 ID，由 list_pages / new_page 返回');

/** 通用列表分页字段（pageSize 默认 20、pageIdx 0 起）；调用方按需保持各自原有字段顺序。 */
export const pageSizeField = z.number().int().positive().optional().describe('每页条数，默认 20');
export const pageIdxField = z.number().int().nonnegative().optional().describe('页码，从 0 开始，默认 0');

const COMPACT_SCHEMA_MAP = new WeakMap<object, z.ZodType>();

/** 为复合字段（如嵌套 target 对象或对象数组）登记一个同校验规则的紧凑副本，供 compactInputSchema 使用。 */
export function withCompactSchema<T extends z.ZodType>(original: T, compact: T): T {
  COMPACT_SCHEMA_MAP.set(original, compact);
  return original;
}

/** 嵌套目标对象字段：原版保留外层说明与字段描述，紧凑副本仅保留外层说明。 */
export function nestedTargetField(label: string) {
  return withCompactSchema(targetObject.describe(label), targetObjectCompact.describe(label));
}

/**
 * 仅供 MCP SDK tools/list 展示的紧凑字段副本：校验规则（type/min/max/enum/optional/strict 等）完全一致，
 * 只去掉重复的字段级 description 元数据（CLI 与 ToolHandler 继续使用完整 schema）。
 */
export function compactInputSchema(shape: ZodRawShape): ZodRawShape {
  const out: Record<string, z.ZodType> = {};
  for (const [key, rawSchema] of Object.entries(shape)) {
    const schema = rawSchema as z.ZodType;
    const registered = COMPACT_SCHEMA_MAP.get(schema);
    out[key] = registered ?? schema.meta({ description: undefined });
  }
  return out as ZodRawShape;
}

/** 由顶层 shape 推导完整输出参数（context 工具直接用）。 */
export type SchemaArgs<S extends ZodRawShape> = z.output<z.ZodObject<S>>;

/** 页面级输入参数：剔除 pageId（由 ToolHandler 路由时补全为 number），供领域方法直接声明入参。 */
export type PageInput<S extends ZodRawShape> = Omit<SchemaArgs<S>, 'pageId'>;
