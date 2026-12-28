/** CSS 读取、DOM/无障碍快照、截图与视口外观模拟工具的纯 zod schema 叶层。 */
import { z } from 'zod';
import { pageIdField, targetFields, type PageInput } from './shared.ts';

export const getCssStylesSchema = {
  pageId: pageIdField,
  ...targetFields,
  computedProperties: z.array(z.string().min(1)).optional().describe('额外要读的 computed style 属性名（kebab-case，如 border-top-width）'),
  customProperties: z.array(z.string().min(1)).optional().describe('要读取的 CSS 自定义属性名（-- 开头）'),
  pseudo: z.enum(['before', 'after']).optional().describe('读取 ::before / ::after 伪元素；computed、customProperties、box、visible 属于伪元素，tag/id/className/inline 属于宿主元素'),
  includeMatchedRules: z.boolean().optional().describe('返回匹配的 CSS 规则及来源（selector/source/line/declarations；declaration 的 resolved 是该声明 var() 解析值；规则按特异性/匹配顺序由高到低分页）'),
  includeInherited: z.boolean().optional().describe('返回继承链上的规则（inheritedDepth=1 起表示祖先层级；传 pseudo 时额外含 inheritedDepth=0 的宿主并标 isHost:true）'),
  includeUserAgentRules: z.boolean().optional().describe('匹配规则中包含浏览器默认 user-agent 规则，默认过滤掉'),
  pageSize: z.number().int().positive().optional().describe('matchedRules / inheritedRules 每页条数，默认 10'),
  pageIdx: z.number().int().nonnegative().optional().describe('规则页码，从 0 开始，默认 0'),
};

export const takeSnapshotSchema = {
  pageId: pageIdField,
  mode: z.enum(['dom', 'accessibility']).optional().describe('快照模式：dom 默认，保留思源 DOM/业务属性；accessibility 读取浏览器无障碍树语义'),
  selector: z.string().min(1).optional().describe('只快照该 CSS 选择器命中的子树（accessibility 模式下按 DOM 子树过滤）'),
  verbose: z.boolean().optional().describe('是否包含更多非交互文本/语义节点（p、pre、code、blockquote、figure 等），默认 false'),
  maxElements: z.number().int().positive().optional().describe('最大元素数，默认 300'),
};

export const takeScreenshotSchema = {
  pageId: pageIdField,
  ...targetFields,
  fullPage: z.boolean().optional().describe('是否整页截图；与 uid/selector/语义定位互斥'),
  format: z.enum(['png', 'jpeg']).optional().describe('默认 png'),
  quality: z.number().int().min(0).max(100).optional().describe('jpeg 质量 0–100'),
  filePath: z.string().min(1).optional().describe('保存路径；优先传绝对路径（相对路径基于 server cwd）。只能写入 cwd、系统临时目录或 --filesystem-root'),
  omitBackground: z.boolean().optional().describe('是否透明背景，默认 false'),
};

export const emulateSchema = {
  pageId: pageIdField,
  viewport: z.string().optional().describe('视口 宽x高，如 390x844'),
  theme: z.enum(['light', 'dark']).optional().describe('思源主题明暗'),
  density: z.enum(['default', 'compact']).optional().describe('思源 UI 密度'),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).optional().describe('prefers-color-scheme'),
  reducedMotion: z.enum(['reduce', 'no-preference']).optional().describe('prefers-reduced-motion'),
  cpuThrottlingRate: z.number().min(1).optional().describe('CPU 节流倍率（>=1，如 4 表示 4 倍降速；1 或省略重置为不限制）'),
};

export const resizePageSchema = {
  pageId: pageIdField,
  width: z.number().int().positive().describe('宽度 px'),
  height: z.number().int().positive().describe('高度 px'),
};

export type CssStylesArgs = PageInput<typeof getCssStylesSchema>;
export type SnapshotArgs = PageInput<typeof takeSnapshotSchema>;
export type ScreenshotArgs = PageInput<typeof takeScreenshotSchema>;
export type EmulateArgs = PageInput<typeof emulateSchema>;
export type ResizePageArgs = PageInput<typeof resizePageSchema>;
