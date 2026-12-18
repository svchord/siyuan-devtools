/** 读取元素样式与 CSS 令牌。 */
import { z } from 'zod';
import { READ_ONLY } from './categories.ts';
import { defineTool, pageIdField, targetFields, type AnyToolDefinition } from './ToolDefinition.ts';

const getCssStyles = defineTool({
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
});

export const cssTools: AnyToolDefinition[] = [
  getCssStyles({
    name: 'get_css_styles',
    title: 'Get CSS styles',
    description:
      '读取元素的 computed style、inline style、盒模型和可见性，常用于确认颜色、尺寸、间距、字体与主题令牌。\n\n'
      + '可用 computedProperties 追加属性，用 customProperties 读取 -- 开头的 CSS 变量（如 --b3-theme-background）。\n\n'
      + '传 pseudo 时读取伪元素的 computed/customProperties/box/visible；伪元素未渲染时 box 为 null、visible 为 false。'
      + 'tag/id/className 与 inline 始终属于宿主元素。',
    annotations: READ_ONLY,
    handler: async (args, manager) =>
      manager.getCssStyles({
        pageId: args.pageId,
        ...(args.uid === undefined ? {} : { uid: args.uid }),
        ...(args.selector === undefined ? {} : { selector: args.selector }),
        ...(args.computedProperties === undefined ? {} : { computedProperties: args.computedProperties }),
        ...(args.customProperties === undefined ? {} : { customProperties: args.customProperties }),
        ...(args.pseudo === undefined ? {} : { pseudo: args.pseudo }),
      }),
  }),
];