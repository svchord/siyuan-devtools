/** 浏览器原生 JS dialog 记录查询。 */
import { z } from 'zod';
import { READ_ONLY } from './categories.ts';
import { definePageTool, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const listDialogsSchema = {
  pageId: pageIdField,
  pageIdx: z.number().int().nonnegative().optional().describe('分页索引，从 0 开始，默认 0'),
  pageSize: z.number().int().positive().optional().describe('每页条数，默认 20'),
};
export type ListDialogsArgs = ResolvedArgs<typeof listDialogsSchema>;

const listDialogs = definePageTool(listDialogsSchema);

export const dialogTools: AnyToolDefinition[] = [
  listDialogs({
    name: 'list_dialogs',
    title: 'List dialogs',
    description:
      '列出页面生命周期内出现过的原生 JS dialog（alert/confirm/prompt/beforeunload），包含稳定 id、类型、消息、默认输入、处理结果与时间戳。\n\n'
      + '动作期间可通过 dialogPolicy/promptText 控制接受或取消；动作之外的延迟弹窗按默认策略取消并记录在这里。',
    annotations: READ_ONLY,
    concurrency: 'page',
    handler: async ({ page, params, signal }) => {
      return page.listDialogs(params, signal ? { signal } : {});
    },
  }),
];