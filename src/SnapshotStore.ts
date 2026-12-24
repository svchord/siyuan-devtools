/**
 * Node 侧快照引用表：uid → 元素句柄（及可选 CDP nodeId/backendNodeId）。
 *
 * 不变量：
 * - uid 形如 `${snapshotId}_${序号}`，不同快照的 uid 空间不重叠，旧 uid 不会命中新快照里的元素；
 * - 元素句柄只在 server 进程持有，页面 window 上不写任何引用状态；
 * - 同一页面的新快照、主 frame 导航或页面关闭都会释放上一份快照的句柄，旧 uid 解析时明确报 STALE_UID。
 */
import type { ElementHandle } from 'playwright-core';

export interface SnapshotEntry {
  handle: ElementHandle;
  /** 轻 DOM 中的唯一 CSS 路径；shadow DOM 内元素为 null（使用 nodeId/backendNodeId 路径定位）。 */
  selector: string | null;
  /** 可直接用于 CSS/DOM CDP 查询的节点 ID，避免再经 CSS 选择器查找（支持 shadow DOM）。 */
  nodeId?: number;
  backendNodeId?: number;
}

export class SnapshotStore {
  readonly #allocateId: () => number;
  #entries = new Map<string, SnapshotEntry>();

  constructor(allocateId?: () => number) {
    let nextId = 1;
    this.#allocateId = allocateId ?? (() => nextId++);
  }

  /** 为新快照分配一个代次 ID（即使随后构建失败也不复用）。 */
  allocate(): number {
    return this.#allocateId();
  }

  /** 用新快照整体替换旧快照，并释放旧快照的元素句柄。 */
  commit(id: number, entries: SnapshotEntry[]): void {
    this.invalidate();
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
  }
}
