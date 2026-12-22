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
      '生成页面紧凑快照并分配 uid（[uid=1_12]），供 click/hover/fill/get_css_styles/evaluate_script 定位。\n\n'
      + 'mode=dom（默认）保留思源 data-node-id/data-type 等业务属性；mode=accessibility 读取浏览器无障碍树语义（辅助理解通用网页角色/名称）。\n'
      + '每次 take_snapshot 分配新代次，旧 uid 或导航后、元素移除后的 uid 会报 STALE_UID，需重新 take_snapshot；可用 selector 只抓子树，避免整页快照过大。',
    annotations: READ_ONLY,
    concurrency: 'page',
    handler: async ({ page, params, signal }) => {
      const snapshot = await page.buildSnapshot(params, signal ? { signal } : {});
      const text = snapshot.text || '(no matching visible elements)';
      const fullText = snapshot.truncated ? `${text}\n# truncated at ${snapshot.count} elements` : text;
      return textWithStructuredResult(fullText, {
        pageId: params.pageId,
        mode: params.mode ?? 'dom',
        snapshot: text,
        count: snapshot.count,
        truncated: snapshot.truncated,
      });
    },
  }),
];