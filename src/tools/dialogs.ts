/** 浏览器原生 JS dialog 查询与处理。 */
import { z } from 'zod';
import { MUTATING, READ_ONLY } from './categories.ts';
import { definePageTool, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const listDialogsSchema = {
  pageId: pageIdField,
  pageIdx: z.number().int().nonnegative().optional().describe('分页索引，从 0 开始，默认 0'),
  pageSize: z.number().int().positive().optional().describe('每页条数，默认 20'),
};
export type ListDialogsArgs = ResolvedArgs<typeof listDialogsSchema>;

export const handleDialogSchema = {
  pageId: pageIdField,
  id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('list_dialogs 返回的待处理弹窗 id；省略时处理最近一个待处理弹窗'),
  action: z.enum(['accept', 'dismiss']).describe('处理动作：accept 接受 / dismiss 取消'),
  promptText: z.string().optional().describe('action=accept 且为 prompt 时的输入文本，默认空字符串'),
};
export type HandleDialogArgs = ResolvedArgs<typeof handleDialogSchema>;

const listDialogs = definePageTool(listDialogsSchema);
const handleDialog = definePageTool(handleDialogSchema);

export const dialogTools: AnyToolDefinition[] = [
  listDialogs({
    name: 'list_dialogs',
    title: 'List dialogs',
    description:
      '列出 CDP 原生 JS dialog 记录（仅对 CDP 弹窗有效；Electron 桌面壳原生 alert/confirm 不走 CDP 且会阻塞调试端口）。\n' +
      '动作内按 dialogPolicy（默认 dismiss）处理；动作外弹窗保持 pending，用 handle_dialog 处理。',
    annotations: READ_ONLY,
    concurrency: 'page',
    blockedByDialog: false,
    handler: async ({ page, params, signal }) => page.listDialogs(params, signal ? { signal } : {}),
  }),
  handleDialog({
    name: 'handle_dialog',
    title: 'Handle dialog',
    description:
      '处理一个仍处 pending 的 CDP 弹窗（id 省略则最近一个），action=accept/dismiss，prompt 可给 promptText；结果写回 list_dialogs 记录，重复处理报 DIALOG_NOT_FOUND。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: false,
    handler: async ({ page, params, signal }) => page.handleDialog(params, signal ? { signal } : {}),
  }),
];
