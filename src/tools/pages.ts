/** 页面生命周期、导航与等待。 */
import { z } from 'zod';
import { MUTATING, READ_ONLY } from './categories.ts';
import {
  definePageTool,
  defineTool,
  dialogFields,
  pageIdField,
  requiredPageIdField,
  type AnyToolDefinition,
  type ResolvedArgs,
} from './ToolDefinition.ts';

const noArgs = defineTool({});

export const newPageSchema = {
  target: z.enum(['electron', 'browser']).optional().describe('electron=桌面客户端（普通会话默认），browser=Chrome（沙盒默认）'),
  url: z.string().min(1).optional().describe('仅 browser。多内核时传完整 URL，如 sandbox_start 的 frontendUrl'),
  frontend: z.enum(['app', 'desktop', 'mobile']).optional().describe('前端类型：electron 默认/只支持 app；browser 默认 desktop，可 app/desktop/mobile'),
  viewport: z.string().optional().describe('视口 宽x高，如 1600x1000 / 390x844；electron launch 模式调整窗口内容尺寸，attach 模式用 CDP 模拟'),
  device: z.string().min(1).optional().describe('仅 browser：playwright-core 设备名，如 "iPhone 13" / "Pixel 7"；mobile 默认 iPhone 13'),
  theme: z.enum(['light', 'dark']).optional().describe('打开后切换思源明暗主题'),
  density: z.enum(['default', 'compact']).optional().describe('打开后设置思源密度；mobile 不支持 compact'),
  isolatedContext: z.string().min(1).optional().describe('仅 browser：隔离浏览器上下文名称；相同名称共享 cookie/storage'),
  workspace: z.string().min(1).optional().describe('仅 electron。工作空间不符报 WORKSPACE_MISMATCH，无法核实报 WORKSPACE_UNVERIFIED'),
  timeout: z.number().int().positive().optional().describe('导航/启动与就绪等待超时 ms，默认 20000'),
};
export type NewPageArgs = ResolvedArgs<typeof newPageSchema>;

const selectPage = defineTool({
  pageId: requiredPageIdField,
  bringToFront: z.boolean().optional().describe('是否带到前台，默认 false'),
});

const closePage = defineTool({
  pageId: requiredPageIdField,
});

export const navigatePageSchema = {
  pageId: pageIdField,
  type: z.enum(['url', 'back', 'forward', 'reload']).optional().describe('不传时：有 url 按 url，否则按 reload'),
  url: z.string().min(1).optional().describe('type=url 时的目标 http/https URL'),
  timeout: z.number().int().positive().optional().describe('超时 ms，默认 30000'),
  ...dialogFields,
};
export type NavigateArgs = ResolvedArgs<typeof navigatePageSchema>;

export const waitForSchema = {
  pageId: pageIdField,
  text: z.array(z.string().min(1)).min(1).describe('要等待的文本列表，任一命中即可'),
  visible: z.boolean().optional().describe('是否要求元素可见，默认 false'),
  timeout: z.number().int().positive().optional().describe('超时 ms，默认 10000'),
};
export type WaitForArgs = ResolvedArgs<typeof waitForSchema>;

const newPage = defineTool(newPageSchema);
const navigatePage = definePageTool(navigatePageSchema);
const waitFor = definePageTool(waitForSchema);

export const pageTools: AnyToolDefinition[] = [
  noArgs({
    name: 'list_pages',
    title: 'List pages',
    description: '列出当前会话页面及 pageId、URL、视口、外观 overrides 和 pendingDialogId；不启动浏览器或桌面端。',
    annotations: READ_ONLY,
    concurrency: 'exclusive',
    handler: async (_args, manager) => ({ pages: await manager.listPages() }),
  }),

  newPage({
    name: 'new_page',
    title: 'New page',
    description: '打开页面（不拉起内核/桌面端）：electron 连已运行桌面端，browser 打开思源 URL；desktop/mobile 自动走 browser。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager) => ({ page: await manager.newPage(args) }),
  }),

  selectPage({
    name: 'select_page',
    title: 'Select page',
    description: '选中已有页面（pageId 必填），bringToFront:true 带到前台（有 pending 弹窗时跳过激活）。',
    annotations: READ_ONLY,
    concurrency: 'exclusive',
    handler: async (args, manager) => ({
      page: await manager.selectPage(args.pageId, args.bringToFront === true),
    }),
  }),

  closePage({
    name: 'close_page',
    title: 'Close page',
    description: '关闭/解除跟踪页面（pageId 必填）：browser 关标签（不能关最后一页），electron 只解除跟踪。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager) => manager.closePage(args.pageId),
  }),

  navigatePage({
    name: 'navigate_page',
    title: 'Navigate page',
    description: '导航页面（type=url/back/forward/reload），等就绪并回放外观 override；遗留弹窗报 DIALOG_OPEN。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => {
      const { navigationType, feedback } = await page.navigate(params, signal ? { signal } : {});
      return { page: { ...(await page.info()) }, navigationType, ...page.formatActionFeedback(feedback) };
    },
  }),

  waitFor({
    name: 'wait_for',
    title: 'Wait for text',
    description: '等待 text 任一文本出现（大小写敏感子串，跨标签/frame）；默认含隐藏文本，visible:true 要求可见。',
    annotations: READ_ONLY,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.waitFor(params, signal ? { signal } : {}),
  }),
];
