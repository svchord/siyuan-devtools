/** 目标解析：uid 走 Node 侧快照句柄，selector 走 Playwright Locator。 */
import type { ElementHandle, Locator, Page } from 'playwright-core';
import type { SnapshotEntry, SnapshotStore } from '../SnapshotStore.ts';
import type { Target } from '../types.ts';
import { UserError, describeError } from '../utils/errors.ts';

export type ResolvedTarget =
  | { kind: 'snapshot'; uid: string; handle: ElementHandle; selector: string | null; label: string }
  | { kind: 'selector'; selector: string; locator: Locator; label: string };

export class ElementResolver {
  readonly #page: Page;
  readonly #snapshots: SnapshotStore;

  constructor(page: Page, snapshots: SnapshotStore) {
    this.#page = page;
    this.#snapshots = snapshots;
  }

  async resolveTarget(target: Target): Promise<ResolvedTarget> {
    const hasUid = Boolean(target.uid && target.uid.trim());
    const hasSelector = Boolean(target.selector && target.selector.trim());
    if (hasUid === hasSelector) {
      throw new UserError('必须且只能提供 uid 或 selector 之一（推荐 take_snapshot 返回的 uid）', 'INVALID_TARGET');
    }
    if (hasUid) {
      const uid = target.uid!.trim();
      const entry = await this.getSnapshotEntry(uid);
      return { kind: 'snapshot', uid, handle: entry.handle, selector: entry.selector, label: `uid=${uid}` };
    }
    const selector = target.selector!.trim();
    const locator = await this.resolveSelectorLocator(selector);
    return { kind: 'selector', selector, locator, label: selector };
  }

  async getSnapshotEntry(uid: string): Promise<SnapshotEntry> {
    const entry = this.#snapshots.get(uid);
    if (!entry) {
      throw new UserError(`uid 不存在或快照已过期：${uid}；请重新调用 take_snapshot`, 'STALE_UID');
    }
    let connected = false;
    try {
      connected = await entry.handle.evaluate((el: Element) => el.isConnected);
    } catch {
      connected = false;
    }
    if (!connected) {
      throw new UserError(`uid 对应元素已从页面移除：${uid}；请重新调用 take_snapshot`, 'STALE_UID');
    }
    return entry;
  }

  async resolveElementHandle(uid: string): Promise<ElementHandle> {
    return (await this.getSnapshotEntry(uid)).handle;
  }

  private async resolveSelectorLocator(selector: string): Promise<Locator> {
    const locator = this.#page.locator(selector);
    let count = 0;
    try {
      count = await locator.count();
    } catch (cause) {
      throw new UserError(`选择器不合法：${selector}（${describeError(cause)}）`, 'INVALID_SELECTOR');
    }
    if (count === 0) {
      throw new UserError(`找不到元素：${selector}`, 'ELEMENT_NOT_FOUND');
    }
    if (count > 1) {
      throw new UserError(`目标命中 ${count} 个元素：${selector}；请收窄 selector 或改用 take_snapshot 的 uid`, 'SELECTION_AMBIGUOUS');
    }
    return locator;
  }

  /**
   * uid 目标要用于必须走 CSS 选择器的路径（拖拽、伪元素 CDP）时，先确认选择器仍指向同一元素；
   * 不一致说明 DOM 已变化，报 STALE_UID 而不是操作到别的元素。
   */
  async verifiedSelector(target: ResolvedTarget): Promise<string> {
    if (target.kind === 'selector') return target.selector;
    if (!target.selector) {
      throw new UserError(`uid ${target.uid} 缺少快照选择器；请重新调用 take_snapshot`, 'STALE_UID');
    }
    const same = await target.handle
      .evaluate((el: Element, selector: string) => document.querySelector(selector) === el, target.selector)
      .catch(() => false);
    if (!same) {
      throw new UserError(`页面已变化，uid ${target.uid} 已失效；请重新调用 take_snapshot`, 'STALE_UID');
    }
    return target.selector;
  }

  async locatorForTarget(target: ResolvedTarget): Promise<Locator> {
    if (target.kind === 'selector') return target.locator;
    return this.#page.locator(await this.verifiedSelector(target));
  }
}