/** 读取元素样式与 CSS 令牌（schema 在 ./schemas/inspection.ts）。 */
import { READ_ONLY } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { getCssStylesSchema } from './schemas/inspection.ts';

const getCssStyles = definePageTool(getCssStylesSchema);

export const cssTools = [
  getCssStyles({
    name: 'get_css_styles',
    title: 'Get CSS styles',
    description: '读取目标（uid/selector/语义）computed/box 与伪元素；规则来源按特异性分页，resolved 只是该声明 var() 值。',
    annotations: READ_ONLY,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.getCssStyles(params, signal ? { signal } : {}),
  }),
] satisfies AnyToolDefinition[];
