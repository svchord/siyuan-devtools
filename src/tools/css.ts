/** 读取元素样式与 CSS 令牌。 */
import { z } from 'zod';
import { READ_ONLY } from './categories.ts';
import { definePageTool, pageIdField, targetFields, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const getCssStylesSchema = {
  pageId: pageIdField,
  ...targetFields,
  computedProperties: z
    .array(z.string().min(1))
    .optional()
    .describe('额外要读的 computed style 属性名（kebab-case，如 border-top-width）'),
  customProperties: z.array(z.string().min(1)).optional().describe('要读取的 CSS 自定义属性名（-- 开头）'),
  pseudo: z
    .enum(['before', 'after'])
    .optional()
    .describe('读取 ::before / ::after 伪元素；computed、customProperties、box、visible 属于伪元素，tag/id/className/inline 属于宿主元素'),
  includeMatchedRules: z
    .boolean()
    .optional()
    .describe('返回匹配的 CSS 规则及来源（selector/source/line/declarations；declaration 的 resolved 是该声明 var() 解析值；规则按特异性/匹配顺序由高到低分页）'),
  includeInherited: z
    .boolean()
    .optional()
    .describe('返回继承链上的规则（inheritedDepth=1 起表示祖先层级；传 pseudo 时额外含 inheritedDepth=0 的宿主并标 isHost:true）'),
  includeUserAgentRules: z
    .boolean()
    .optional()
    .describe('匹配规则中包含浏览器默认 user-agent 规则，默认过滤掉'),
  pageSize: z.number().int().positive().optional().describe('matchedRules / inheritedRules 每页条数，默认 10'),
  pageIdx: z.number().int().nonnegative().optional().describe('规则页码，从 0 开始，默认 0'),
};
export type CssStylesArgs = ResolvedArgs<typeof getCssStylesSchema>;

const getCssStyles = definePageTool(getCssStylesSchema);

export const cssTools: AnyToolDefinition[] = [
  getCssStyles({
    name: 'get_css_styles',
    title: 'Get CSS styles',
    description:
      '读取元素的 computed style、inline style、盒模型和可见性，常用于确认颜色、尺寸、间距、字体与主题令牌。\n\n'
      + '目标支持 uid、selector 或思源语义定位（blockId、dataType、dataSubtype）。可用 computedProperties 追加属性，用 customProperties 读取 -- 开头的 CSS 变量（如 --b3-theme-background）。\n\n'
      + '传 pseudo 时读取伪元素的 computed/customProperties/box/visible；伪元素未渲染时 box 为 null、visible 为 false。'
      + 'tag/id/className 与 inline 始终属于宿主元素。\n\n'
      + '排查层叠/来源时传 includeMatchedRules 与 includeInherited，按规则分页返回来源文件、行号与声明；resolved 是该声明自身 var() 解析出的值，最终生效的属性计算值以顶层 computed 为准（不输出近似的 active 标签）。默认不包含冗长的 user-agent 规则。',
    annotations: READ_ONLY,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.getCssStyles(params, signal ? { signal } : {}),
  }),
];