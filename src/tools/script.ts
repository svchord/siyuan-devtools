/** 在页面中执行脚本（schema 在 ./schemas/input.ts）。 */
import { RISKY } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { evaluateScriptSchema } from './schemas/input.ts';

const evaluateScript = definePageTool(evaluateScriptSchema);

export const scriptTools = [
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
] satisfies AnyToolDefinition[];
