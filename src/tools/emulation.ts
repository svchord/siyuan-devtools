/** 视口与外观模拟。 */
import { z } from 'zod';
import { MUTATING } from './categories.ts';
import { definePageTool, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const emulateSchema = {
  pageId: pageIdField,
  viewport: z.string().optional().describe('视口 宽x高，如 390x844'),
  theme: z.enum(['light', 'dark']).optional().describe('思源主题明暗'),
  density: z.enum(['default', 'compact']).optional().describe('思源 UI 密度'),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).optional().describe('prefers-color-scheme'),
  reducedMotion: z.enum(['reduce', 'no-preference']).optional().describe('prefers-reduced-motion'),
};
export type EmulateArgs = ResolvedArgs<typeof emulateSchema>;

export const resizePageSchema = {
  pageId: pageIdField,
  width: z.number().int().positive().describe('宽度 px'),
  height: z.number().int().positive().describe('高度 px'),
};
export type ResizePageArgs = ResolvedArgs<typeof resizePageSchema>;

const emulate = definePageTool(emulateSchema);
const resizePage = definePageTool(resizePageSchema);

export const emulationTools: AnyToolDefinition[] = [
  emulate({
    name: 'emulate',
    title: 'Emulate',
    description:
      '调整当前页面的视口与外观：viewport（宽x高）、思源 theme（light/dark）、density（default/compact）、colorScheme 与 reducedMotion。\n\n'
      + '每次调用是整组替换：没传的字段会被清除并回退到首次 override 前的状态（一次传全）。'
      + 'theme/density 会记为该页的显式 override（navigate_page 后回放）；返回的 appearance 是现读的 observed 状态。'
      + 'electron launch 模式调整桌面窗口内容尺寸（受最小尺寸限制，以返回的 appearance.viewport 为准）；attach 模式与 browser 模式用 CDP 模拟视口。'
      + '切换前端 desktop/mobile 请用 new_page(target:"browser", frontend:...)。',
    annotations: MUTATING,
    // 视口模拟在 Electron 下会改真实窗口尺寸，与其它页面操作互斥。
    concurrency: 'exclusive',
    handler: async ({ page, params, signal }) => page.emulate(params, signal ? { signal } : {}),
  }),

  resizePage({
    name: 'resize_page',
    title: 'Resize page',
    description:
      '把页面视口调整为指定宽高（CSS 像素），不改变 DPR、触摸和 UA。\n\n'
      + 'electron launch 模式改桌面窗口内容尺寸（返回实际尺寸），attach/browser 模式用 CDP 模拟。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async ({ page, params, signal }) =>
      page.resize(params.width, params.height, signal ? { signal } : {}),
  }),
];