/** 控制台消息。 */
import { z } from 'zod';
import { READ_ONLY } from './categories.ts';
import { definePageTool, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const listConsoleMessagesSchema = {
  pageId: pageIdField,
  types: z
    .array(z.enum(['log', 'debug', 'info', 'error', 'warning']))
    .optional()
    .describe('只返回这些类型；不传返回全部'),
  pageSize: z.number().int().positive().optional().describe('每页条数，默认 20'),
  pageIdx: z.number().int().nonnegative().optional().describe('页码，从 0 开始，默认 0'),
};
export type ConsoleArgs = ResolvedArgs<typeof listConsoleMessagesSchema>;

const listConsoleMessages = definePageTool(listConsoleMessagesSchema);

export const consoleTools: AnyToolDefinition[] = [
  listConsoleMessages({
    name: 'list_console_messages',
    title: 'List console messages',
    description: '列出当前页面自上次导航以来的 console 与 pageerror 消息，可按类型过滤并分页。',
    annotations: READ_ONLY,
    concurrency: 'page',
    handler: async ({ page, params, signal }) => page.listConsoleMessages(params, signal ? { signal } : {}),
  }),
];