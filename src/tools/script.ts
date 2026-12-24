/** 在页面中执行脚本。 */
import { z } from 'zod';
import { RISKY } from './categories.ts';
import { definePageTool, dialogFields, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const evaluateScriptSchema = {
  pageId: pageIdField,
  function: z
    .string()
    .min(1)
    .describe('函数表达式，如 (el) => el.textContent；或 format=script 时的脚本体'),
  format: z.enum(['function', 'script']).optional().describe('默认 function'),
  args: z.array(z.string().min(1)).optional().describe('函数参数对应的元素 uid 列表（仅 format=function）'),
  waitForStableDom: z.boolean().optional().describe('执行前是否等待 DOM 短暂静默、执行后是否等待字体/动画落定，默认 true'),
  ...dialogFields,
};
export type EvaluateScriptArgs = ResolvedArgs<typeof evaluateScriptSchema>;

const evaluateScript = definePageTool(evaluateScriptSchema);

export const scriptTools: AnyToolDefinition[] = [
  evaluateScript({
    name: 'evaluate_script',
    title: 'Evaluate script',
    description:
      '在页面里执行 JavaScript 并返回 JSON 可序列化结果；format=function 时 function 是函数表达式。\n\n'
      + 'args 传 take_snapshot 的 uid 数组作为函数参数；format=script 时 function 是 async 脚本体，需显式 return。任意 JS 可改 DOM/发请求，谨慎使用。',
    annotations: RISKY,
    // 任意脚本可能触发全局副作用、修改主题/窗口状态，与其它页面操作互斥执行。
    concurrency: 'exclusive',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.evaluateScript(params, signal ? { signal } : {}),
  }),
];