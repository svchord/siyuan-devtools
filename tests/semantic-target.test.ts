/** 思源语义化元素定位：blockId/dataType/dataSubtype 转 data-* 选择器与冲突校验。 */
import { describe, expect, it, vi } from 'vitest';
import type { Locator, Page } from 'playwright-core';
import { ElementResolver } from '../src/page/ElementResolver.ts';
import { SnapshotStore } from '../src/page/snapshot/SnapshotStore.ts';

function makeResolver(count = 1) {
  const calls: string[] = [];
  const locator = vi.fn((selector: string) => {
    calls.push(selector);
    return { selector, count: async () => count } as unknown as Locator;
  });
  const page = { locator } as unknown as Page;
  const resolver = new ElementResolver(page, new SnapshotStore());
  return { resolver, locator, calls };
}

describe('ElementResolver 思源语义定位', () => {
  it('把 blockId/dataType/dataSubtype 组合为唯一 data-* 属性选择器', async () => {
    const { resolver, locator } = makeResolver();
    const target = await resolver.resolveTarget({
      blockId: '20241201000000-abcdefg',
      dataType: 'NodeHeading',
      dataSubtype: 'h2',
    });
    const expected = '[data-node-id="20241201000000-abcdefg"][data-type="NodeHeading"][data-subtype="h2"]';
    expect(locator).toHaveBeenCalledWith(expected);
    expect(target).toMatchObject({
      kind: 'selector',
      selector: expected,
      label: 'blockId=20241201000000-abcdefg, dataType=NodeHeading, dataSubtype=h2',
    });
  });

  it('属性值中的引号和反斜杠会被转义', async () => {
    const { resolver } = makeResolver();
    const target = await resolver.resolveTarget({ blockId: 'a"b\\c' });
    expect(target.kind).toBe('selector');
    if (target.kind === 'selector') {
      expect(target.selector).toBe('[data-node-id="a\\"b\\\\c"]');
    }
  });

  it('与 uid/selector 互斥，且必须至少提供一种定位方式', async () => {
    const { resolver, locator } = makeResolver();
    await expect(resolver.resolveTarget({ uid: '1_1', blockId: 'abc' })).rejects.toMatchObject({
      code: 'INVALID_TARGET',
    });
    await expect(resolver.resolveTarget({ selector: 'body', dataType: 'NodeParagraph' })).rejects.toMatchObject({
      code: 'INVALID_TARGET',
    });
    await expect(resolver.resolveTarget({})).rejects.toMatchObject({ code: 'INVALID_TARGET' });
    expect(locator).not.toHaveBeenCalled();
  });

  it('语义定位未命中/多命中时给出语义标签与对应错误码', async () => {
    const missing = makeResolver(0);
    await expect(missing.resolver.resolveTarget({ blockId: 'missing' })).rejects.toMatchObject({
      code: 'ELEMENT_NOT_FOUND',
      message: expect.stringContaining('blockId=missing'),
    });

    const ambiguous = makeResolver(3);
    await expect(ambiguous.resolver.resolveTarget({ dataType: 'NodeParagraph' })).rejects.toMatchObject({
      code: 'SELECTION_AMBIGUOUS',
      message: expect.stringContaining('dataType=NodeParagraph'),
    });
  });
});