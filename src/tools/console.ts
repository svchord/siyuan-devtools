/** 控制台消息（schema 在 ./schemas/diagnostics.ts）。 */
import { READ_ONLY } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { getConsoleMessageSchema, listConsoleMessagesSchema } from './schemas/diagnostics.ts';

const listConsoleMessages = definePageTool(listConsoleMessagesSchema);
const getConsoleMessage = definePageTool(getConsoleMessageSchema);

export const consoleTools = [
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
] satisfies AnyToolDefinition[];
