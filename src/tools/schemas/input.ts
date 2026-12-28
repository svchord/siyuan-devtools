/** 页面交互与脚本执行工具的纯 zod schema 叶层（input + script）。 */
import { z } from 'zod';
import { dialogFields, nestedTargetField, pageIdField, targetFields, type PageInput } from './shared.ts';

export const clickSchema = {
  pageId: pageIdField,
  ...targetFields,
  dblClick: z.boolean().optional().describe('是否双击，默认 false'),
  button: z.enum(['left', 'right', 'middle']).optional().describe('鼠标按键，默认 left'),
  timeout: z.number().int().positive().optional().describe('动作超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
  ...dialogFields,
};

export const hoverSchema = {
  pageId: pageIdField,
  ...targetFields,
  timeout: z.number().int().positive().optional().describe('动作超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
  ...dialogFields,
};

export const fillSchema = {
  pageId: pageIdField,
  ...targetFields,
  value: z.string().describe('输入值；select 传选项 value 或 label'),
  timeout: z.number().int().positive().optional().describe('动作超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
  ...dialogFields,
};

export const typeTextSchema = {
  pageId: pageIdField,
  ...targetFields,
  text: z.string().min(1).describe('要逐键输入的文本（触发真实键盘输入链路，适合 Protyle 富文本编辑器）'),
  delay: z.number().int().nonnegative().optional().describe('相邻按键间隔 ms，默认 0'),
  timeout: z.number().int().positive().optional().describe('聚焦目标元素时的动作超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
  ...dialogFields,
};

export const uploadFileSchema = {
  pageId: pageIdField,
  ...targetFields,
  files: z.array(z.string().min(1)).min(1).describe('要上传的本地文件路径（绝对路径，或相对 server cwd；须在允许根目录内）'),
  timeout: z.number().int().positive().optional().describe('上传或等待文件选择框的超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
  ...dialogFields,
};

export const pressKeySchema = {
  pageId: pageIdField,
  key: z.string().min(1).describe('Playwright 按键名或组合键，如 Enter、Escape、Control+A、ArrowDown'),
  ...dialogFields,
};

export const dragSchema = {
  pageId: pageIdField,
  from: nestedTargetField('起点元素'),
  to: nestedTargetField('终点元素'),
  timeout: z.number().int().positive().optional().describe('动作超时 ms'),
  ...dialogFields,
};

export const evaluateScriptSchema = {
  pageId: pageIdField,
  function: z.string().min(1).describe('函数表达式，如 (el) => el.textContent；或 format=script 时的脚本体'),
  format: z.enum(['function', 'script']).optional().describe('默认 function'),
  args: z.array(z.string().min(1)).optional().describe('函数参数对应的元素 uid 列表（仅 format=function）'),
  waitForStableDom: z.boolean().optional().describe('执行前是否等待 DOM 短暂静默、执行后是否等待字体/动画落定，默认 true'),
  ...dialogFields,
};

export type ClickArgs = PageInput<typeof clickSchema>;
export type HoverArgs = PageInput<typeof hoverSchema>;
export type FillArgs = PageInput<typeof fillSchema>;
export type TypeTextArgs = PageInput<typeof typeTextSchema>;
export type UploadFileArgs = PageInput<typeof uploadFileSchema>;
export type PressKeyArgs = PageInput<typeof pressKeySchema>;
export type DragArgs = PageInput<typeof dragSchema>;
export type EvaluateScriptArgs = PageInput<typeof evaluateScriptSchema>;
