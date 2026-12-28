/** 浏览器原生 JS dialog 查询与处理（schema 在 ./schemas/diagnostics.ts）。 */
import { MUTATING, READ_ONLY } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { handleDialogSchema, listDialogsSchema } from './schemas/diagnostics.ts';

const listDialogs = definePageTool(listDialogsSchema);
const handleDialog = definePageTool(handleDialogSchema);

export const dialogTools = [
  listDialogs({
    name: 'list_dialogs',
    title: 'List dialogs',
    description: '分页列出最近 100 条 CDP JS dialog（动作内按 dialogPolicy 处理，动作外保持 pending；Electron 原生弹窗不走 CDP）。',
    annotations: READ_ONLY,
    concurrency: 'page',
    blockedByDialog: false,
    handler: async ({ page, params, signal }) => page.listDialogs(params, signal ? { signal } : {}),
  }),
  handleDialog({
    name: 'handle_dialog',
    title: 'Handle dialog',
    description: '处理仍处 pending 的 CDP 弹窗（id 省略取最近一个，accept/dismiss，可给 promptText）；重复处理报 DIALOG_NOT_FOUND。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: false,
    handler: async ({ page, params, signal }) => page.handleDialog(params, signal ? { signal } : {}),
  }),
] satisfies AnyToolDefinition[];
