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
  cpuThrottlingRate: z.number().min(1).optional().describe('CPU 节流倍率（>=1，如 4 表示 4 倍降速；1 或省略重置为不限制）'),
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
    description: '整组替换视口、主题/密度/媒体与 cpuThrottlingRate（>=1，1 或省略重置）；成功后导航/刷新自动回放。',
    annotations: MUTATING,
    // 视口模拟在 Electron 下会改真实窗口尺寸，与其它页面操作互斥。
    concurrency: 'exclusive',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.emulate(params, signal ? { signal } : {}),
  }),

  resizePage({
    name: 'resize_page',
    title: 'Resize page',
    description: '只调页面视口宽高（px），不改 DPR/UA：electron launch 改窗口，其余用 CDP。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) =>
      page.resize(params.width, params.height, signal ? { signal } : {}),
  }),
];
