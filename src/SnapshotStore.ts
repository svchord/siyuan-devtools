/**
 * Node 侧快照引用表：uid → 元素句柄。
 *
 * 不变量：
 * - uid 形如 `${snapshotId}_${序号}`，不同快照的 uid 空间不重叠，旧 uid 不会命中新快照里的元素；
 * - 元素句柄只在 server 进程持有，页面 window 上不写任何引用状态；
 * - 新快照、导航或页面关闭都会释放上一份快照的句柄，旧 uid 解析时明确报 STALE_UID。
 */
import type { ElementHandle } from 'playwright-core';

export interface SnapshotEntry {
  handle: ElementHandle;
  /** 快照时算出的唯一 CSS 路径；仅用于必须走选择器的 CDP 路径（使用前会校验仍指向同一元素）。 */
  selector: string | null;
}

export class SnapshotStore {
  readonly #allocateId: () => number;
  #id: number | null = null;
  #entries = new Map<string, SnapshotEntry>();

  constructor(allocateId?: () => number) {
    let nextId = 1;
    this.#allocateId = allocateId ?? (() => nextId++);
  }

  get id(): number | null {
    return this.#id;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** 为新快照分配一个代次 ID（即使随后构建失败也不复用）。 */
  allocate(): number {
    return this.#allocateId();
  }

  /** 用新快照整体替换旧快照，并释放旧快照的元素句柄。 */
  commit(id: number, entries: SnapshotEntry[]): void {
    this.invalidate();
    this.#id = id;
    entries.forEach((entry, index) => {
      this.#entries.set(`${id}_${index + 1}`, entry);
    });
  }

  get(uid: string): SnapshotEntry | undefined {
    return this.#entries.get(uid);
  }

  /** 释放当前快照的全部句柄并清空引用表。 */
  invalidate(): void {
    for (const entry of this.#entries.values()) {
      void entry.handle.dispose().catch(() => undefined);
    }
    this.#entries.clear();
    this.#id = null;
  }
}
