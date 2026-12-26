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

const emulate = definePageTool(emulateSchema);
const resizePage = definePageTool(resizePageSchema);

export const emulationTools: AnyToolDefinition[] = [
  emulate({
    name: 'emulate',
    title: 'Emulate',
    description:
      '调整视口与思源外观（theme/density/colorScheme/reducedMotion），整组替换：未传字段回退首次 override 前状态。\n\n'
      + 'overrides 成功后提交并在导航与页面刷新后回放；electron launch 改窗口尺寸，attach/browser 用 CDP；切换前端用 new_page。',
    annotations: MUTATING,
    // 视口模拟在 Electron 下会改真实窗口尺寸，与其它页面操作互斥。
    concurrency: 'exclusive',
    blockedByDialog: true,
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
    blockedByDialog: true,
    handler: async ({ page, params, signal }) =>
      page.resize(params.width, params.height, signal ? { signal } : {}),
  }),
];
