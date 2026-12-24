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
  target: z
    .enum(['electron', 'browser'])
    .optional()
    .describe('electron=桌面客户端（默认）；browser=Chrome 浏览器。可用 SIYUAN_DEVTOOLS_TARGET 改默认'),
  url: z
    .string()
    .min(1)
    .optional()
    .describe('仅 browser：显式 URL；缺省用本会话内核或 SIYUAN_PORT（不可达不自动拉起桌面端）'),
  frontend: z
    .enum(['app', 'desktop', 'mobile'])
    .optional()
    .describe('前端类型：electron 默认/只支持 app；browser 默认 desktop，可 app/desktop/mobile'),
  viewport: z
    .string()
    .optional()
    .describe('视口 宽x高，如 1600x1000 / 390x844；electron launch 模式调整窗口内容尺寸，attach 模式用 CDP 模拟'),
  device: z
    .string()
    .min(1)
    .optional()
    .describe('仅 browser：playwright-core 设备名，如 "iPhone 13" / "Pixel 7"；mobile 默认 iPhone 13'),
  theme: z.enum(['light', 'dark']).optional().describe('打开后切换思源明暗主题'),
  density: z.enum(['default', 'compact']).optional().describe('打开后设置思源密度；mobile 不支持 compact'),
  isolatedContext: z
    .string()
    .min(1)
    .optional()
    .describe('仅 browser：隔离浏览器上下文名称；相同名称共享 cookie/storage'),
  workspace: z
    .string()
    .min(1)
    .optional()
    .describe('仅 electron：期望工作空间（校验一致，不符报 WORKSPACE_MISMATCH）'),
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
    description:
      '列出当前 MCP 会话跟踪的页面及 pageId、URL、target、前端类型、视口、主题、密度；不会启动浏览器或桌面客户端。',
    annotations: READ_ONLY,
    concurrency: 'exclusive',
    handler: async (_args, manager) => ({ pages: await manager.listPages() }),
  }),

  newPage({
    name: 'new_page',
    title: 'New page',
    description:
      '打开调试页面（不自动拉起桌面端或内核）：electron 连接已运行桌面端并采纳主窗口；browser 用 Chrome 打开思源前端。桌面端先用 launch_client，沙盒先 sandbox_start 并传其 url。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager) => ({ page: await manager.newPage(args) }),
  }),

  selectPage({
    name: 'select_page',
    title: 'Select page',
    description: '把一个已有页面设为当前选中页；可同时把它带到前台（桌面客户端窗口会激活）。',
    annotations: READ_ONLY,
    concurrency: 'exclusive',
    handler: async (args, manager) => ({
      page: await manager.selectPage(args.pageId, args.bringToFront === true),
    }),
  }),

  closePage({
    name: 'close_page',
    title: 'Close page',
    description:
      '关闭指定页面；electron 只解除 MCP 跟踪、不关闭桌面窗口，browser 不能关闭最后一个页面。',
    annotations: MUTATING,
    concurrency: 'exclusive',
    handler: async (args, manager) => manager.closePage(args.pageId),
  }),

  navigatePage({
    name: 'navigate_page',
    title: 'Navigate page',
    description:
      '导航页面（url/back/forward/reload），等待思源就绪并回放该页 theme/density override。type=url 需传 url；弹窗用 dialogPolicy/promptText 控制。',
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
    description: '等待页面文本出现（大小写敏感子串匹配，支持跨内联标签与跨 frame）；visible=false（默认）匹配隐藏文本，visible=true 时要求可见；成功后不自动附快照。',
    annotations: READ_ONLY,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.waitFor(params, signal ? { signal } : {}),
  }),
];