/** 页面生命周期、导航与等待。schema 在 ./schemas/pages.ts。 */
import { MUTATING, READ_ONLY } from './categories.ts';
import { definePageTool, defineTool, type AnyToolDefinition } from './ToolDefinition.ts';
import {
  closePageSchema,
  listPagesSchema,
  navigatePageSchema,
  newPageSchema,
  selectPageSchema,
  waitForSchema,
} from './schemas/pages.ts';

const listPages = defineTool(listPagesSchema);
const newPage = defineTool(newPageSchema);
const selectPage = defineTool(selectPageSchema);
const closePage = defineTool(closePageSchema);
const navigatePage = definePageTool(navigatePageSchema);
const waitFor = definePageTool(waitForSchema);

export const pageTools = [
  listPages({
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
] satisfies AnyToolDefinition[];
