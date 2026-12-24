/** DOM 快照构建与 uid 句柄提交。 */
import type { ElementHandle, Page } from 'playwright-core';
import { settle, takeSnapshot } from '../page-scripts/index.ts';
import type { SnapshotEntry, SnapshotStore } from '../SnapshotStore.ts';
import { UserError } from '../utils/errors.ts';

export interface SnapshotArgs {
  mode?: 'dom' | 'accessibility' | undefined;
  selector?: string | undefined;
  verbose?: boolean | undefined;
  maxElements?: number | undefined;
}

export interface BuiltSnapshot {
  text: string;
  count: number;
  truncated: boolean;
}

export class SnapshotBuilder {
  readonly #page: Page;
  readonly #snapshots: SnapshotStore;

  constructor(page: Page, snapshots: SnapshotStore) {
    this.#page = page;
    this.#snapshots = snapshots;
  }

  async build(
    args: SnapshotArgs,
    options: { signal?: AbortSignal; skipSettle?: boolean } = {}
  ): Promise<BuiltSnapshot> {
    options.signal?.throwIfAborted();
    if (!options.skipSettle) await this.#page.evaluate(settle);
    options.signal?.throwIfAborted();
    const snapshotId = this.#snapshots.allocate();
    const resultHandle = await this.#page.evaluateHandle(takeSnapshot, {
      snapshotId,
      ...(args.selector === undefined ? {} : { selector: args.selector }),
      ...(args.verbose === undefined ? {} : { verbose: args.verbose }),
      ...(args.maxElements === undefined ? {} : { maxElements: args.maxElements }),
    });
    const entries: SnapshotEntry[] = [];
    let committed = false;
    try {
      const meta = await resultHandle.evaluate(
        (result: { text: string; count: number; truncated: boolean; error: string | null }) => ({
          text: result.text,
          count: result.count,
          truncated: result.truncated,
          error: result.error,
        })
      );
      if (meta.error === 'SELECTOR_NOT_FOUND') {
        throw new UserError(`take_snapshot 的 selector 找不到元素：${args.selector ?? ''}`, 'ELEMENT_NOT_FOUND');
      }
      const selectors = await resultHandle.evaluate(
        (result: { selectors: Array<string | null> }) => result.selectors
      );
      const elementsHandle = await resultHandle.getProperty('elements');
      try {
        const properties = await elementsHandle.getProperties();
        const retained = new Set<unknown>();
        try {
          for (let index = 0; index < meta.count; index += 1) {
            const property = properties.get(String(index));
            const element: ElementHandle | null = property?.asElement() ?? null;
            if (!element || !property) {
              throw new Error(`take_snapshot 的第 ${index + 1} 个元素无法解析为 ElementHandle`);
            }
            retained.add(property);
            entries.push({ handle: element, selector: selectors[index] ?? null });
          }
        } finally {
          // 未交给 SnapshotStore 的属性句柄（length、越界及中途失败项）全部释放。
          for (const property of properties.values()) {
            if (!retained.has(property)) await property.dispose().catch(() => undefined);
          }
        }
      } finally {
        await elementsHandle.dispose().catch(() => undefined);
      }
      this.#snapshots.commit(snapshotId, entries);
      committed = true;
      return { text: meta.text, count: meta.count, truncated: meta.truncated };
    } finally {
      if (!committed) {
        for (const entry of entries) await entry.handle.dispose().catch(() => undefined);
      }
      await resultHandle.dispose().catch(() => undefined);
    }
  }
}