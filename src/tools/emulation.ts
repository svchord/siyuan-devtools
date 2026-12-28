/** 视口与外观模拟（schema 在 ./schemas/inspection.ts）。 */
import { MUTATING } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { emulateSchema, resizePageSchema } from './schemas/inspection.ts';

const emulate = definePageTool(emulateSchema);
const resizePage = definePageTool(resizePageSchema);

export const emulationTools = [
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
] satisfies AnyToolDefinition[];
