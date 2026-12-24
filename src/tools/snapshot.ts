/** 页面 DOM 快照。 */
import { z } from 'zod';
import { textWithStructuredResult } from '../McpResponse.ts';
import { READ_ONLY } from './categories.ts';
import { definePageTool, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

export const takeSnapshotSchema = {
  pageId: pageIdField,
  mode: z
    .enum(['dom', 'accessibility'])
    .optional()
    .describe('快照模式：dom 默认，保留思源 DOM/业务属性；accessibility 读取浏览器无障碍树语义'),
  selector: z.string().min(1).optional().describe('只快照该 CSS 选择器命中的子树（accessibility 模式下按 DOM 子树过滤）'),
  verbose: z.boolean().optional().describe('是否包含更多非交互文本/语义节点（p、pre、code、blockquote、figure 等），默认 false'),
  maxElements: z.number().int().positive().optional().describe('最大元素数，默认 300'),
};
export type SnapshotArgs = ResolvedArgs<typeof takeSnapshotSchema>;

const takeSnapshot = definePageTool(takeSnapshotSchema);

export const snapshotTools: AnyToolDefinition[] = [
  takeSnapshot({
    name: 'take_snapshot',
    title: 'Take snapshot',
    description:
      '生成页面紧凑快照并分配 uid（[uid=1_12]），供 click/hover/fill/type_text/get_css_styles/evaluate_script 定位。\n\n'
      + 'mode=dom（默认）输出思源 blockId/dataType/dataSubtype 属性（供语义定位直接使用），只把块级 [data-type^="Node"] 和 [data-node-id] 纳入候选以减少内联 span 噪声；mode=accessibility 读取浏览器无障碍树语义。\n'
      + '同一页面每次新快照换代次：该页旧 uid 会报 STALE_UID（其他页面不受影响），导航后或元素移除后同样失效，需重新 take_snapshot；可用 selector 只抓子树，避免整页快照过大。',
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
];