/** 页面生命周期、导航与等待。 */
import { z } from 'zod';
import { MUTATING, READ_ONLY } from './categories.ts';
import { defineTool, pageIdField, type AnyToolDefinition } from './ToolDefinition.ts';

const noArgs = defineTool({});

const newPage = defineTool({
  target: z
    .enum(['electron', 'browser'])
    .optional()
    .describe('electron=桌面客户端（默认）；browser=Chrome 浏览器。可用 SIYUAN_DEVTOOLS_TARGET 改默认'),
  url: z
    .string()
    .min(1)
    .optional()
    .describe('仅 browser：显式思源 URL；不传则按 frontend 和 SIYUAN_PORT 拼标准入口（无本地内核时自动拉起桌面客户端）'),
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
    .describe('electron launch 或 browser 自动拉起桌面端时指定工作空间路径；不传则复用思源上次工作空间（保留主题与插件配置）'),
  timeout: z.number().int().positive().optional().describe('导航/启动与就绪等待超时 ms，默认 20000'),
});

const selectPage = defineTool({
  pageId: pageIdField,
  bringToFront: z.boolean().optional().describe('是否带到前台，默认 false'),
});

const closePage = defineTool({
  pageId: pageIdField,
});

const navigatePage = defineTool({
  pageId: pageIdField,
  type: z.enum(['url', 'back', 'forward', 'reload']).optional().describe('不传时：有 url 按 url，否则按 reload'),
  url: z.string().min(1).optional().describe('type=url 时的目标 http/https URL'),
  timeout: z.number().int().positive().optional().describe('超时 ms，默认 30000'),
});

const waitFor = defineTool({
  pageId: pageIdField,
  text: z.array(z.string().min(1)).min(1).describe('要等待的文本列表，任一命中即可'),
  visible: z.boolean().optional().describe('是否要求元素可见，默认 false'),
  timeout: z.number().int().positive().optional().describe('超时 ms，默认 10000'),
});

export const pageTools: AnyToolDefinition[] = [
  noArgs({
    name: 'list_pages',
    title: 'List pages',
    description:
      '列出当前 MCP 会话跟踪的页面及 pageId、URL、target、前端类型、视口、主题、密度；不会启动浏览器或桌面客户端。',
    annotations: READ_ONLY,
    handler: async (_args, manager) => ({ pages: await manager.listPages() }),
  }),

  newPage({
    name: 'new_page',
    title: 'New page',
    description:
      '打开调试目标：默认 electron（连接/启动思源桌面端）；target=browser 用 Chrome 打开思源前端，内核未运行时自动拉起桌面端。\n\n'
      + 'frontend=desktop/mobile 未指定 target 时自动走 browser；electron 仅支持 app 且不接受 url/device/isolatedContext。',
    annotations: MUTATING,
    handler: async (args, manager) => ({
      page: await manager.newPage({
        ...(args.target === undefined ? {} : { target: args.target }),
        ...(args.url === undefined ? {} : { url: args.url }),
        ...(args.frontend === undefined ? {} : { frontend: args.frontend }),
        ...(args.viewport === undefined ? {} : { viewport: args.viewport }),
        ...(args.device === undefined ? {} : { device: args.device }),
        ...(args.theme === undefined ? {} : { theme: args.theme }),
        ...(args.density === undefined ? {} : { density: args.density }),
        ...(args.isolatedContext === undefined ? {} : { isolatedContext: args.isolatedContext }),
        ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
        ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
      }),
    }),
  }),

  selectPage({
    name: 'select_page',
    title: 'Select page',
    description: '把一个已有页面设为当前选中页；可同时把它带到前台（桌面客户端窗口会激活）。',
    annotations: MUTATING,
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
      '导航页面（url/back/forward/reload），完成后等待思源前端就绪并恢复该页的 theme 与 density。\n\n'
      + 'type=url 需要 url；back / forward / reload 不需要 url。',
    annotations: MUTATING,
    handler: async (args, manager) => ({
      page: await manager.navigatePage({
        pageId: args.pageId,
        ...(args.type === undefined ? {} : { type: args.type }),
        ...(args.url === undefined ? {} : { url: args.url }),
        ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
      }),
    }),
  }),

  waitFor({
    name: 'wait_for',
    title: 'Wait for text',
    description: '等待页面文本出现；visible=true 时要求包含该文本的元素可见。',
    annotations: READ_ONLY,
    handler: async (args, manager) =>
      manager.waitFor({
        pageId: args.pageId,
        text: args.text,
        ...(args.visible === undefined ? {} : { visible: args.visible }),
        ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
      }),
  }),
];