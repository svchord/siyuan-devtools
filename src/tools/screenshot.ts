/** 页面截图。 */
import { z } from 'zod';
import { jsonResult } from '../McpResponse.ts';
import { MUTATING } from './categories.ts';
import { defineTool, pageIdField, targetFields, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const takeScreenshotSchema = {
  pageId: pageIdField,
  ...targetFields,
  fullPage: z.boolean().optional().describe('是否整页截图；与 uid/selector 互斥'),
  format: z.enum(['png', 'jpeg']).optional().describe('默认 png'),
  quality: z.number().int().min(0).max(100).optional().describe('jpeg 质量 0–100'),
  filePath: z
    .string()
    .min(1)
    .optional()
    .describe('保存路径；优先传绝对路径（相对路径基于 server cwd）。只能写入 cwd、系统临时目录或 --filesystem-root'),
  omitBackground: z.boolean().optional().describe('是否透明背景，默认 false'),
};
export type ScreenshotArgs = ResolvedArgs<typeof takeScreenshotSchema>;

const takeScreenshot = defineTool(takeScreenshotSchema);

export const screenshotTools: AnyToolDefinition[] = [
  takeScreenshot({
    name: 'take_screenshot',
    title: 'Take screenshot',
    description:
      '截图整页或指定元素；不传 filePath 时返回 image content，传 filePath 时写入文件并只返回路径/字节数。\n\n'
      + '优先传绝对路径（相对路径基于 server cwd）；支持 png / jpeg。'
      + 'filePath 只能落在 cwd、系统临时目录或 --filesystem-root 下（--allow-unrestricted-paths 可放开）。',
    // 带 filePath 会写盘，不能标 readOnly。
    annotations: MUTATING,
    handler: async (args, manager) => {
      const shot = await manager.takeScreenshot(args);
      if (shot.filePath) {
        return jsonResult({
          ok: true,
          filePath: shot.filePath,
          mimeType: shot.mimeType,
          bytes: shot.bytes,
        });
      }
      return {
        content: [
          { type: 'image', data: shot.buffer.toString('base64'), mimeType: shot.mimeType },
          { type: 'text', text: JSON.stringify({ ok: true, mimeType: shot.mimeType, bytes: shot.bytes }) },
        ],
      };
    },
  }),
];
