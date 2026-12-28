import { describe, expect, it, vi } from 'vitest';
import type { ElementHandle, Page } from 'playwright-core';
import { AccessibilitySnapshotBuilder } from '../src/page/snapshot/AccessibilitySnapshotBuilder.ts';
import { SnapshotStore } from '../src/page/snapshot/SnapshotStore.ts';
import { elementsForBackendIds } from '../src/page/cdpNode.ts';

vi.mock('../src/page/cdpNode.ts', () => ({ elementsForBackendIds: vi.fn() }));

describe('Accessibility 子树快照', () => {
  it('分批筛选后截断，过滤、超限和取消时释放临时句柄', async () => {
    const handles = Array.from({ length: 150 }, () => ({ dispose: vi.fn(async () => {}) }));
    const nodes = handles.map((_, i) => ({
      nodeId: String(i), backendDOMNodeId: i, role: { value: 'button' }, name: { value: 'button' + i },
    }));
    const resolve = vi.mocked(elementsForBackendIds).mockImplementation(async (_page, _cdp, ids) =>
      ids.map((i) => handles[i!] as unknown as ElementHandle)
    );
    const root = { dispose: vi.fn(async () => {}) };
    const page = {
      context: () => ({ newCDPSession: async () => ({ send: async () => ({ nodes }) }) }),
      $: async () => root,
      evaluate: async (_fn: unknown, [, batch]: [unknown, typeof handles]) =>
        batch.map((h) => handles.indexOf(h) >= 65),
    };
    const store = new SnapshotStore();
    const builder = new AccessibilitySnapshotBuilder(page as unknown as Page, store);
    const args = { selector: '#late', maxElements: 1 };
    const result = await builder.build(args, { skipSettle: true });
    expect(result).toMatchObject({ count: 1, truncated: true });
    expect(result.text).toContain('button65');
    expect(resolve).toHaveBeenCalledTimes(2);
    for (const [i, h] of handles.entries()) {
      expect(h.dispose).toHaveBeenCalledTimes(i < 128 && i !== 65 ? 1 : 0);
    }
    const controller = new AbortController();
    resolve.mockImplementationOnce(async () => {
      controller.abort();
      return [handles[140] as unknown as ElementHandle];
    });
    await expect(builder.build(args, { skipSettle: true, signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(handles[140]!.dispose).toHaveBeenCalledTimes(1);
    expect(root.dispose).toHaveBeenCalledTimes(2);
    expect(handles[65]!.dispose).not.toHaveBeenCalled();
    store.invalidate();
    expect(handles[65]!.dispose).toHaveBeenCalledTimes(1);
  });
});
