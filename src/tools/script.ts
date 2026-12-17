/** 在页面中执行脚本。 */
import { z } from 'zod';
import { RISKY } from './categories.ts';
import { defineTool, pageIdField, type AnyToolDefinition } from './ToolDefinition.ts';

const evaluateScript = defineTool({
  pageId: pageIdField,
  function: z
    .string()
    .min(1)
    .describe('函数表达式，如 (el) => el.textContent；或 format=script 时的脚本体'),
  format: z.enum(['function', 'script']).optional().describe('默认 function'),
  args: z.array(z.string().min(1)).optional().describe('函数参数对应的元素 uid 列表（仅 format=function）'),
  waitForStableDom: z.boolean().optional().describe('执行前后是否等待字体/动画落定，默认 true'),
});

export const scriptTools: AnyToolDefinition[] = [
  evaluateScript({
    name: 'evaluate_script',
    title: 'Evaluate script',
    description:
      '在页面里执行 JavaScript 并返回 JSON 可序列化结果；format=function 时 function 是函数表达式。\n\n'
      + 'args 传 take_snapshot 的 uid 数组作为函数参数；format=script 时 function 是 async 脚本体，需显式 return。任意 JS 可改 DOM/发请求，谨慎使用。',
    annotations: RISKY,
    handler: async (args, manager) =>
      manager.evaluateScript({
        pageId: args.pageId,
        function: args.function,
        ...(args.format === undefined ? {} : { format: args.format }),
        ...(args.args === undefined ? {} : { args: args.args }),
        ...(args.waitForStableDom === undefined ? {} : { waitForStableDom: args.waitForStableDom }),
      }),
  }),
];