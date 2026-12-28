/** 页面截图（schema 在 ./schemas/inspection.ts）。 */
import { DEFAULT_INLINE_IMAGE_BYTES, defaultArtifactStore } from '../ArtifactStore.ts';
import { jsonResult } from '../McpResponse.ts';
import { MUTATING } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { takeScreenshotSchema } from './schemas/inspection.ts';

const takeScreenshot = definePageTool(takeScreenshotSchema);

export const screenshotTools = [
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
] satisfies AnyToolDefinition[];
