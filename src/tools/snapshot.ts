/** 页面 DOM 快照。 */
import { z } from 'zod';
import { textResult } from '../McpResponse.ts';
import { READ_ONLY } from './categories.ts';
import { defineTool, pageIdField, type AnyToolDefinition } from './ToolDefinition.ts';

const takeSnapshot = defineTool({
  pageId: pageIdField,
  selector: z.string().min(1).optional().describe('只快照该 CSS 选择器命中的子树'),
  verbose: z.boolean().optional().describe('是否包含更多非交互文本/语义节点（p、pre、code、blockquote、figure 等），默认 false'),
  maxElements: z.number().int().positive().optional().describe('最大元素数，默认 300'),
});

export const snapshotTools: AnyToolDefinition[] = [
  takeSnapshot({
    name: 'take_snapshot',
    title: 'Take snapshot',
    description:
      '生成页面紧凑 DOM 快照并分配 uid（[uid=eN]），供 click/hover/fill/get_css_styles/evaluate_script 定位。\n\n'
      + '页面导航或 DOM 变化后 uid 可能失效，需重新 take_snapshot；可用 selector 只抓子树，避免整页快照过大。',
    annotations: READ_ONLY,
    handler: async (args, manager) => {
      const snapshot = await manager.takeSnapshot({
        pageId: args.pageId,
        ...(args.selector === undefined ? {} : { selector: args.selector }),
        ...(args.verbose === undefined ? {} : { verbose: args.verbose }),
        ...(args.maxElements === undefined ? {} : { maxElements: args.maxElements }),
      });
      const text = snapshot.text || '(no matching visible elements)';
      return textResult(snapshot.truncated ? `${text}\n# truncated at ${snapshot.count} elements` : text);
    },
  }),
];