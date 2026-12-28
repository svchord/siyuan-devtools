/** 页面 DOM 快照（schema 在 ./schemas/inspection.ts）。 */
import { textWithStructuredResult } from '../McpResponse.ts';
import { READ_ONLY } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { takeSnapshotSchema } from './schemas/inspection.ts';

const takeSnapshot = definePageTool(takeSnapshotSchema);

export const snapshotTools = [
  takeSnapshot({
    name: 'take_snapshot',
    title: 'Take snapshot',
    description: '生成带 [uid=x_y] 的快照（mode=dom 含思源属性，accessibility 读无障碍树）；同页新快照作废该页旧 uid。',
    annotations: READ_ONLY,
    concurrency: 'page',
    blockedByDialog: true,
    handler: async ({ page, params, signal }) => {
      const snapshot = await page.buildSnapshot(params, signal ? { signal } : {});
      const text = snapshot.text || '(no matching visible elements)';
      const fullText = snapshot.truncated ? `${text}\n# truncated at ${snapshot.count} elements` : text;
      return textWithStructuredResult(fullText, {
        pageId: params.pageId,
        mode: params.mode ?? 'dom',
        count: snapshot.count,
        truncated: snapshot.truncated,
      });
    },
  }),
] satisfies AnyToolDefinition[];
