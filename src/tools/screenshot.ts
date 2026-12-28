/** 页面截图。 */
import { z } from 'zod';
import { DEFAULT_INLINE_IMAGE_BYTES, defaultArtifactStore } from '../ArtifactStore.ts';
import { jsonResult } from '../McpResponse.ts';
import { MUTATING } from './categories.ts';
import { definePageTool, pageIdField, targetFields, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const takeScreenshotSchema = {
  pageId: pageIdField,
  ...targetFields,
  fullPage: z.boolean().optional().describe('是否整页截图；与 uid/selector/语义定位互斥'),
  format: z.enum(['png', 'jpeg']).optional().describe('默认 png'),
  quality: z.number().int().min(0).max(100).optional().describe('jpeg 质量 0–100'),
  filePath: z.string().min(1).optional().describe('保存路径；优先传绝对路径（相对路径基于 server cwd）。只能写入 cwd、系统临时目录或 --filesystem-root'),
  omitBackground: z.boolean().optional().describe('是否透明背景，默认 false'),
};
export type ScreenshotArgs = ResolvedArgs<typeof takeScreenshotSchema>;

const takeScreenshot = definePageTool(takeScreenshotSchema);

export const screenshotTools: AnyToolDefinition[] = [
  takeScreenshot({
    name: 'take_screenshot',
    title: 'Take screenshot',
    description: '截图整页或目标（会等 settle/滚动定位）；传 filePath 回路径，省略时 >2MB 存受管临时文件回 autoSaved。',
    // 带 filePath 会写盘，不能标 readOnly。
    annotations: MUTATING,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => {
      const shot = await page.takeScreenshot(params, signal ? { signal } : {});
      if (shot.filePath) {
        return jsonResult({
          ok: true,
          pageId: params.pageId,
          filePath: shot.filePath,
          mimeType: shot.mimeType,
          bytes: shot.bytes,
        });
      }
      if (shot.bytes > DEFAULT_INLINE_IMAGE_BYTES) {
        // 大图不内联 base64：保存为受管临时文件，只返回路径/类型/大小。
        const saved = await defaultArtifactStore.saveBuffer(shot.buffer, {
          extension: shot.mimeType === 'image/jpeg' ? '.jpeg' : '.png',
          prefix: 'screenshot',
        });
        return jsonResult({
          ok: true,
          pageId: params.pageId,
          filePath: saved.filePath,
          mimeType: shot.mimeType,
          bytes: shot.bytes,
          autoSaved: true,
        });
      }
      const meta = { ok: true, pageId: params.pageId, mimeType: shot.mimeType, bytes: shot.bytes };
      return {
        content: [
          { type: 'image', data: shot.buffer.toString('base64'), mimeType: shot.mimeType },
          { type: 'text', text: JSON.stringify(meta) },
        ],
        structuredContent: meta,
      };
    },
  }),
];
