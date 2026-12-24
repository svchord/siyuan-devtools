/** 页面交互：点击、悬停、填充、逐键输入、文件上传、按键、拖拽。 */
import { z } from 'zod';
import { MUTATING } from './categories.ts';
import {
  definePageTool,
  dialogFields,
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
  ...dialogFields,
};
export type ClickArgs = ResolvedArgs<typeof clickSchema>;

export const hoverSchema = {
  pageId: pageIdField,
  ...targetFields,
  timeout: z.number().int().positive().optional().describe('动作超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
  ...dialogFields,
};
export type HoverArgs = ResolvedArgs<typeof hoverSchema>;

export const fillSchema = {
  pageId: pageIdField,
  ...targetFields,
  value: z.string().describe('输入值；select 传选项 value 或 label'),
  timeout: z.number().int().positive().optional().describe('动作超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
  ...dialogFields,
};
export type FillArgs = ResolvedArgs<typeof fillSchema>;

export const typeTextSchema = {
  pageId: pageIdField,
  ...targetFields,
  text: z.string().min(1).describe('要逐键输入的文本（触发真实键盘输入链路，适合 Protyle 富文本编辑器）'),
  delay: z.number().int().nonnegative().optional().describe('相邻按键间隔 ms，默认 0'),
  timeout: z.number().int().positive().optional().describe('聚焦目标元素时的动作超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
  ...dialogFields,
};
export type TypeTextArgs = ResolvedArgs<typeof typeTextSchema>;

export const uploadFileSchema = {
  pageId: pageIdField,
  ...targetFields,
  files: z
    .array(z.string().min(1))
    .min(1)
    .describe('要上传的本地文件路径（绝对路径，或相对 server cwd；须在允许根目录内）'),
  timeout: z.number().int().positive().optional().describe('上传或等待文件选择框的超时 ms'),
  includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
  ...dialogFields,
};
export type UploadFileArgs = ResolvedArgs<typeof uploadFileSchema>;

export const pressKeySchema = {
  pageId: pageIdField,
  key: z.string().min(1).describe('Playwright 按键名或组合键，如 Enter、Escape、Control+A、ArrowDown'),
  ...dialogFields,
};
export type PressKeyArgs = ResolvedArgs<typeof pressKeySchema>;

export const dragSchema = {
  pageId: pageIdField,
  from: targetObject.describe('起点元素'),
  to: targetObject.describe('终点元素'),
  timeout: z.number().int().positive().optional().describe('动作超时 ms'),
  ...dialogFields,
};
export type DragArgs = ResolvedArgs<typeof dragSchema>;

const click = definePageTool(clickSchema);
const hover = definePageTool(hoverSchema);
const fill = definePageTool(fillSchema);
const typeText = definePageTool(typeTextSchema);
const uploadFile = definePageTool(uploadFileSchema);
const pressKey = definePageTool(pressKeySchema);
const drag = definePageTool(dragSchema);

export const inputTools: AnyToolDefinition[] = [
  click({
    name: 'click',
    title: 'Click',
    description:
      '点击元素；uid 来自 take_snapshot，或用 selector / 思源语义定位（blockId、dataType、dataSubtype）直接定位（与 uid 互斥，要求唯一命中），dblClick=true 双击。\n\n' +
      'includeSnapshot=true 时在动作后返回新快照。pageId 省略时使用当前选中页。有 pending 原生弹窗时报 DIALOG_OPEN，先用 handle_dialog 处理。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.click(params, signal ? { signal } : {}),
  }),

  hover({
    name: 'hover',
    title: 'Hover',
    description: '悬停到元素上；uid 来自 take_snapshot，或传唯一命中的 selector / 思源语义定位。\n\nincludeSnapshot=true 返回动作后的新快照。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.hover(params, signal ? { signal } : {}),
  }),

  fill({
    name: 'fill',
    title: 'Fill',
    description:
      '填充 input/textarea/contenteditable 或选择 select 选项（直接设值，不等同逐键输入；富文本逐键输入用 type_text）；value 为空字符串可清空。\n\n' +
      'uid 来自 take_snapshot，或传唯一命中的 selector / 思源语义定位（blockId、dataType、dataSubtype）。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.fill(params, signal ? { signal } : {}),
  }),

  typeText({
    name: 'type_text',
    title: 'Type text',
    description:
      '用键盘逐键输入文本（触发真实键盘输入事件）；不传目标字段时输入到当前焦点元素（适合点击进 Protyle 编辑区后使用），传目标时先点击聚焦再输入。\n\n' +
      '动作期间弹窗按 dialogPolicy（默认 dismiss）处理；pageId 省略使用当前选中页。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.typeText(params, signal ? { signal } : {}),
  }),

  uploadFile({
    name: 'upload_file',
    title: 'Upload file',
    description:
      '给 <input type="file"> 设置本地文件，或点击按钮/区域触发 filechooser 并选择文件。files 路径须在 server cwd、系统临时目录或 --filesystem-root 内。\n\n' +
      '找不到文件报 FILE_NOT_FOUND，越界报 PATH_NOT_ALLOWED。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.uploadFile(params, signal ? { signal } : {}),
  }),

  pressKey({
    name: 'press_key',
    title: 'Press key',
    description: '向页面发送按键或组合键，如 Enter、Escape、Control+A、ArrowDown（输入长文本请用 type_text）。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.pressKey(params, signal ? { signal } : {}),
  }),

  drag({
    name: 'drag',
    title: 'Drag',
    description: '把 from 元素拖拽到 to 元素；两端均支持 uid（来自 take_snapshot）、唯一 selector 或思源语义定位（blockId/dataType/dataSubtype）。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.drag(params, signal ? { signal } : {}),
  }),
];
