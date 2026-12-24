/** SnapshotStore：uid 代次隔离、跨页面隔离与 Node 侧句柄生命周期。 */
import { describe, expect, it, vi } from 'vitest';
import type { ElementHandle } from 'playwright-core';
import { SnapshotStore } from '../src/SnapshotStore.ts';

function fakeHandle(): { handle: ElementHandle; dispose: ReturnType<typeof vi.fn> } {
  const dispose = vi.fn(async () => undefined);
  return { handle: { dispose } as unknown as ElementHandle, dispose };
}

describe('SnapshotStore', () => {
  it('uid 带快照代次，新快照不会让旧 uid 命中新元素', () => {
    const store = new SnapshotStore();
    const first = fakeHandle();
    const second = fakeHandle();
    const third = fakeHandle();

    const id1 = store.allocate();
    store.commit(id1, [{ handle: first.handle, selector: '#a' }]);
    expect(store.get(`${id1}_1`)?.handle).toBe(first.handle);

    const id2 = store.allocate();
    expect(id2).toBe(id1 + 1);
    store.commit(id2, [
      { handle: second.handle, selector: '#b' },
      { handle: third.handle, selector: '#c' },
    ]);

    expect(store.get(`${id1}_1`)).toBeUndefined();
    expect(store.get(`${id2}_1`)?.handle).toBe(second.handle);
    expect(store.get(`${id2}_2`)?.handle).toBe(third.handle);
  });

  it('替换快照与 invalidate 会释放旧句柄', () => {
    const store = new SnapshotStore();
    const first = fakeHandle();
    const second = fakeHandle();
    const id1 = store.allocate();
    store.commit(id1, [{ handle: first.handle, selector: null }]);
    expect(first.dispose).not.toHaveBeenCalled();

    const id2 = store.allocate();
    store.commit(id2, [{ handle: second.handle, selector: null }]);
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(second.dispose).not.toHaveBeenCalled();

    store.invalidate();
    expect(second.dispose).toHaveBeenCalledTimes(1);
    expect(store.get(`${id2}_1`)).toBeUndefined();
  });

  it('allocate 不复用代次，且不同页面 store 的快照互不使对方 uid 失效', () => {
    let next = 1;
    const allocate = (): number => next++;
    const page1 = new SnapshotStore(allocate);
    const page2 = new SnapshotStore(allocate);
    const h1 = fakeHandle();
    const h2 = fakeHandle();
    const first = page1.allocate();
    const second = page2.allocate();
    page1.commit(first, [{ handle: h1.handle, selector: '#p1' }]);
    page2.commit(second, [{ handle: h2.handle, selector: '#p2' }]);

    expect(first).toBe(1);
    expect(second).toBe(2);
    expect(page1.get(`${first}_1`)?.handle).toBe(h1.handle);
    expect(page2.get(`${second}_1`)?.handle).toBe(h2.handle);
  });
});
