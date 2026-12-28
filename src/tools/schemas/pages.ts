/** 页面生命周期、导航、等待与桌面客户端连接工具的纯 zod schema 叶层（pages + client）。 */
import { z } from 'zod';
import { dialogFields, pageIdField, requiredPageIdField, type PageInput, type SchemaArgs } from './shared.ts';

export const listPagesSchema = {};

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

export const selectPageSchema = {
  pageId: requiredPageIdField,
  bringToFront: z.boolean().optional().describe('是否带到前台，默认 false'),
};

export const closePageSchema = {
  pageId: requiredPageIdField,
};

export const navigatePageSchema = {
  pageId: pageIdField,
  type: z.enum(['url', 'back', 'forward', 'reload']).optional().describe('不传时：有 url 按 url，否则按 reload'),
  url: z.string().min(1).optional().describe('type=url 时的目标 http/https URL'),
  timeout: z.number().int().positive().optional().describe('超时 ms，默认 30000'),
  ...dialogFields,
};

export const waitForSchema = {
  pageId: pageIdField,
  text: z.array(z.string().min(1)).min(1).describe('要等待的文本列表，任一命中即可'),
  visible: z.boolean().optional().describe('是否要求元素可见，默认 false'),
  timeout: z.number().int().positive().optional().describe('超时 ms，默认 10000'),
};

export const launchClientSchema = {
  workspace: z.string().min(1).optional().describe('期望工作空间。不符报 WORKSPACE_MISMATCH，无法核实报 WORKSPACE_UNVERIFIED'),
  timeout: z.number().int().positive().optional().describe('超时 ms（默认 20000）'),
};

export type NewPageArgs = SchemaArgs<typeof newPageSchema>;
export type SelectPageArgs = SchemaArgs<typeof selectPageSchema>;
export type ClosePageArgs = SchemaArgs<typeof closePageSchema>;
export type NavigateArgs = PageInput<typeof navigatePageSchema>;
export type WaitForArgs = PageInput<typeof waitForSchema>;
export type LaunchClientArgs = SchemaArgs<typeof launchClientSchema>;
