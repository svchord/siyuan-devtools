/** 页面交互：点击、悬停、填充、按键、拖拽。 */
import { z } from 'zod';
import { MUTATING } from './categories.ts';
import {
  defineTool,
  pageIdField,
  targetFields,
  targetObject,
  type AnyToolDefinition,
  type ResolvedArgs,
} from './ToolDefinition.ts';

export const clickSchema = {
  pageId: pageIdField,
  ...targetFields,
  dblClick: z.boolean().optional().describe('是否双击，默认 false'),
  button: z.enum(['left', 'right', 'middle']).optional().describe('鼠标按键，默认 left'),
  timeout: z.number().int().positive().optional().describe('动作超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
};
export type ClickArgs = ResolvedArgs<typeof clickSchema>;

export const hoverSchema = {
  pageId: pageIdField,
  ...targetFields,
  timeout: z.number().int().positive().optional().describe('动作超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
};
export type HoverArgs = ResolvedArgs<typeof hoverSchema>;

export const fillSchema = {
  pageId: pageIdField,
  ...targetFields,
  value: z.string().describe('输入值；select 传选项 value 或 label'),
  timeout: z.number().int().positive().optional().describe('动作超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
};
export type FillArgs = ResolvedArgs<typeof fillSchema>;

export const pressKeySchema = {
  pageId: pageIdField,
  key: z.string().min(1).describe('Playwright 按键名或组合键，如 Enter、Escape、Control+A、ArrowDown'),
};
export type PressKeyArgs = ResolvedArgs<typeof pressKeySchema>;

export const dragSchema = {
  pageId: pageIdField,
  from: targetObject.describe('起点元素'),
  to: targetObject.describe('终点元素'),
  timeout: z.number().int().positive().optional().describe('动作超时 ms'),
};
export type DragArgs = ResolvedArgs<typeof dragSchema>;

const click = defineTool(clickSchema);
const hover = defineTool(hoverSchema);
const fill = defineTool(fillSchema);
const pressKey = defineTool(pressKeySchema);
const drag = defineTool(dragSchema);

export const inputTools: AnyToolDefinition[] = [
  click({
    name: 'click',
    title: 'Click',
    description:
      '点击元素；uid 来自 take_snapshot，或用 selector 直接定位（二选一，selector 必须唯一命中），dblClick=true 双击。\n\n'
      + 'includeSnapshot=true 时在动作后返回新快照。pageId 省略时使用当前选中页。',
    annotations: MUTATING,
    handler: async (args, manager) => manager.click(args),
  }),

  hover({
    name: 'hover',
    title: 'Hover',
    description: '悬停到元素上；uid 来自 take_snapshot，或传唯一命中的 selector。\n\nincludeSnapshot=true 返回动作后的新快照。',
    annotations: MUTATING,
    handler: async (args, manager) => manager.hover(args),
  }),

  fill({
    name: 'fill',
    title: 'Fill',
    description:
      '填充输入框、textarea、contenteditable 或选择 select 选项；value 为空字符串可清空。\n\n'
      + 'uid 来自 take_snapshot，或传唯一命中的 selector。',
    annotations: MUTATING,
    handler: async (args, manager) => manager.fill(args),
  }),

  pressKey({
    name: 'press_key',
    title: 'Press key',
    description: '向页面发送按键，如 Enter、Escape、Control+A、ArrowDown。',
    annotations: MUTATING,
    handler: async (args, manager) => manager.pressKey(args),
  }),

  drag({
    name: 'drag',
    title: 'Drag',
    description: '把 from 元素拖拽到 to 元素；两端均支持 uid（来自 take_snapshot）或唯一 selector。',
    annotations: MUTATING,
    handler: async (args, manager) => manager.drag(args),
  }),
];
