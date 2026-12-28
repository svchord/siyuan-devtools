/** 控制台消息。 */
import { z } from 'zod';
import { READ_ONLY } from './categories.ts';
import { definePageTool, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const listConsoleMessagesSchema = {
  pageId: pageIdField,
  types: z.array(z.enum(['log', 'debug', 'info', 'error', 'warning'])).optional().describe('只返回这些类型；不传返回全部'),
  pageSize: z.number().int().positive().optional().describe('每页条数，默认 20'),
  pageIdx: z.number().int().nonnegative().optional().describe('页码，从 0 开始，默认 0'),
};
export type ConsoleArgs = ResolvedArgs<typeof listConsoleMessagesSchema>;

export const getConsoleMessageSchema = {
  pageId: pageIdField,
  id: z.number().int().positive().describe('list_console_messages 返回的消息 id'),
};
export type GetConsoleMessageArgs = ResolvedArgs<typeof getConsoleMessageSchema>;

const listConsoleMessages = definePageTool(listConsoleMessagesSchema);
const getConsoleMessage = definePageTool(getConsoleMessageSchema);

export const consoleTools: AnyToolDefinition[] = [
  listConsoleMessages({
    name: 'list_console_messages',
    title: 'List console messages',
    description: '分页列出本页 console 与 pageerror 摘要（types 过滤；主 frame 导航后清空但 id 递增）。',
    annotations: READ_ONLY,
    concurrency: 'page',
    handler: async ({ page, params, signal }) => page.listConsoleMessages(params, signal ? { signal } : {}),
  }),
  getConsoleMessage({
    name: 'get_console_message',
    title: 'Get console message',
    description: '按 id 读取单条 console 消息全文、源码位置、参数摘要与堆栈。',
    annotations: READ_ONLY,
    concurrency: 'page',
    handler: async ({ page, params, signal }) => page.getConsoleMessage(params, signal ? { signal } : {}),
  }),
];
