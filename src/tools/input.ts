/** 页面交互：点击、悬停、填充、逐键输入、文件上传、按键、拖拽（schema 在 ./schemas/input.ts）。 */
import { MUTATING } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import {
  clickSchema,
  dragSchema,
  fillSchema,
  hoverSchema,
  pressKeySchema,
  typeTextSchema,
  uploadFileSchema,
} from './schemas/input.ts';

const click = definePageTool(clickSchema);
const hover = definePageTool(hoverSchema);
const fill = definePageTool(fillSchema);
const typeText = definePageTool(typeTextSchema);
const uploadFile = definePageTool(uploadFileSchema);
const pressKey = definePageTool(pressKeySchema);
const drag = definePageTool(dragSchema);

export const inputTools = [
  click({
    name: 'click',
    title: 'Click',
    description: '点击目标（uid/selector/语义三选一且唯一命中）；dblClick 双击，includeSnapshot 附新快照，遗留弹窗报 DIALOG_OPEN。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.click(params, signal ? { signal } : {}),
  }),

  hover({
    name: 'hover',
    title: 'Hover',
    description: '悬停到目标元素（uid/selector/语义三选一），includeSnapshot:true 附新快照。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.hover(params, signal ? { signal } : {}),
  }),

  fill({
    name: 'fill',
    title: 'Fill',
    description: '直接设目标 value（"" 清空）或 select 选项；真实键盘输入先 click 再 type_text。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.fill(params, signal ? { signal } : {}),
  }),

  typeText({
    name: 'type_text',
    title: 'Type text',
    description: '逐键键盘输入（传目标先点击聚焦，不传输入到当前焦点，适合 Protyle）；delay 为按键间隔 ms。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.typeText(params, signal ? { signal } : {}),
  }),

  uploadFile({
    name: 'upload_file',
    title: 'Upload file',
    description: '上传 files 到目标 file input 或触发 filechooser；路径限 cwd/tmp/--filesystem-root，越界 PATH_NOT_ALLOWED。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.uploadFile(params, signal ? { signal } : {}),
  }),

  pressKey({
    name: 'press_key',
    title: 'Press key',
    description: '发送按键或组合键（如 Enter、Control+A）；长文本输入用 type_text。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.pressKey(params, signal ? { signal } : {}),
  }),

  drag({
    name: 'drag',
    title: 'Drag',
    description: '把 from 拖到 to（from/to 支持 uid/selector/语义三选一）。',
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => page.drag(params, signal ? { signal } : {}),
  }),
] satisfies AnyToolDefinition[];
