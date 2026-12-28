/** 目标解析：uid 走 Node 侧快照句柄，selector 走 Playwright Locator。 */
import type { ElementHandle, Locator, Page } from 'playwright-core';
import type { SnapshotEntry, SnapshotStore } from './snapshot/SnapshotStore.ts';
import type { Target } from '../tools/schemas/shared.ts';
import { UserError, describeError } from '../utils/errors.ts';

export type ResolvedTarget =
  | {
      kind: 'snapshot';
      uid: string;
      handle: ElementHandle;
      label: string;
    }
  | { kind: 'selector'; selector: string; locator: Locator; label: string };

function cssAttributeValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** 是否提供了任一目标定位字段（uid/selector/语义字段）。 */
export function hasTargetFields(target: Target): boolean {
  return Boolean(
    target.uid?.trim() ||
      target.selector?.trim() ||
      target.blockId?.trim() ||
      target.dataType?.trim() ||
      target.dataSubtype?.trim()
  );
}

/** 把思源语义字段转成唯一的 data-* 属性选择器；blockId 是块 ID，dataType/dataSubtype 是节点/子类型。 */
function semanticSelector(target: Target): { selector: string; label: string } | null {
  const blockId = target.blockId?.trim();
  const dataType = target.dataType?.trim();
  const dataSubtype = target.dataSubtype?.trim();
  if (!blockId && !dataType && !dataSubtype) return null;
  const parts: string[] = [];
  const labelParts: string[] = [];
  if (blockId) {
    parts.push(`[data-node-id=${cssAttributeValue(blockId)}]`);
    labelParts.push(`blockId=${blockId}`);
  }
  if (dataType) {
    parts.push(`[data-type=${cssAttributeValue(dataType)}]`);
    labelParts.push(`dataType=${dataType}`);
  }
  if (dataSubtype) {
    parts.push(`[data-subtype=${cssAttributeValue(dataSubtype)}]`);
    labelParts.push(`dataSubtype=${dataSubtype}`);
  }
  return { selector: parts.join(''), label: labelParts.join(', ') };
}

export type NormalizedTargetSpec =
  | { kind: 'uid'; uid: string; label: string }
  | { kind: 'selector'; selector: string; label: string };

/**
 * 校验三选一互斥并把目标归一化为 uid 或 CSS/语义选择器（不要求此刻已存在元素；
 * 是否存在/唯一由 ElementResolver 或调用方按需校验）。
 */
export function normalizeTargetSpec(target: Target): NormalizedTargetSpec {
  const uid = target.uid?.trim();
  const selector = target.selector?.trim();
  const semantic = semanticSelector(target);
  const modes = Number(Boolean(uid)) + Number(Boolean(selector)) + Number(Boolean(semantic));
  if (modes !== 1) {
    throw new UserError(
      '必须且只能提供 uid、selector 或思源语义定位（blockId/dataType/dataSubtype）之一（推荐 take_snapshot 返回的 uid）',
      'INVALID_TARGET'
    );
  }
  if (uid) return { kind: 'uid', uid, label: `uid=${uid}` };
  if (selector) return { kind: 'selector', selector, label: selector };
  return { kind: 'selector', selector: semantic!.selector, label: semantic!.label };
}

export class ElementResolver {
  readonly #page: Page;
  readonly #snapshots: SnapshotStore;

  constructor(page: Page, snapshots: SnapshotStore) {
    this.#page = page;
    this.#snapshots = snapshots;
  }

  async resolveTarget(target: Target): Promise<ResolvedTarget> {
    const spec = normalizeTargetSpec(target);
    if (spec.kind === 'uid') {
      const entry = await this.getSnapshotEntry(spec.uid);
      return {
        kind: 'snapshot',
        uid: spec.uid,
        handle: entry.handle,
        label: spec.label,
      };
    }
    const locator = await this.resolveSelectorLocator(spec.selector, spec.label);
    return { kind: 'selector', selector: spec.selector, locator, label: spec.label };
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

  private async resolveSelectorLocator(selector: string, label?: string): Promise<Locator> {
    const locator = this.#page.locator(selector);
    const display = label && label !== selector ? `${label}（${selector}）` : selector;
    let count = 0;
    try {
      count = await locator.count();
    } catch (cause) {
      throw new UserError(`选择器不合法：${display}（${describeError(cause)}）`, 'INVALID_SELECTOR');
    }
    if (count === 0) {
      throw new UserError(`找不到元素：${display}`, 'ELEMENT_NOT_FOUND');
    }
    if (count > 1) {
      throw new UserError(
        `目标命中 ${count} 个元素：${display}；请收窄 selector 或改用 take_snapshot 的 uid/更精确的语义定位`,
        'SELECTION_AMBIGUOUS'
      );
    }
    return locator;
  }
}
