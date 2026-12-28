/** 在页面中执行脚本。 */
import { z } from 'zod';
import { RISKY } from './categories.ts';
import { definePageTool, dialogFields, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const evaluateScriptSchema = {
  pageId: pageIdField,
  function: z.string().min(1).describe('函数表达式，如 (el) => el.textContent；或 format=script 时的脚本体'),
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
    description: '页面内执行 JS（function 表达式可传 args=uid 数组；format=script 脚本体需 return）。',
    annotations: RISKY,
    // 任意脚本可能触发全局副作用、修改主题/窗口状态，与其它页面操作互斥执行。
    concurrency: 'exclusive',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.evaluateScript(params, signal ? { signal } : {}),
  }),
];
