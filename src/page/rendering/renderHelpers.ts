/**
 * 渲染测量共用的引擎句柄与目标预校验：静态诊断与录制使用同一个 createRenderEngine 工厂，
 * 语义/选择器归一化复用 ElementResolver，uid 句柄来自 SnapshotStore（不 dispose 快照句柄）。
 */
import type { ElementHandle, JSHandle, Page } from 'playwright-core';
import { createRenderEngine, type RenderEngine, type RenderTargetSpecInput } from '../../page-scripts/rendering.ts';
import { UserError, describeError } from '../../utils/errors.ts';
import { withTimeout } from '../../utils/async.ts';
import { normalizeTargetSpec, type ElementResolver } from '../ElementResolver.ts';
import type { Target } from '../../tools/schemas/shared.ts';

export interface PreparedTarget {
  index: number;
  kind: 'selector' | 'uid';
  label: string;
  selector?: string;
  uid?: string;
  initialCount: number;
}

export interface PreparedTargets {
  specs: RenderTargetSpecInput[];
  /** 与 specs 对齐：uid 目标为 SnapshotStore 中的句柄（非本工具所有，不可 dispose），selector 目标为 null。 */
  fixedElements: Array<ElementHandle | null>;
  infos: PreparedTarget[];
}

export async function createEngineHandle(page: Page, timeoutMs = 15_000): Promise<JSHandle> {
  return await withTimeout(
    page.evaluateHandle(createRenderEngine),
    timeoutMs,
    () => new UserError('页面渲染测量引擎初始化超时', 'RENDER_ENGINE_UNAVAILABLE')
  );
}

/**
 * 预校验目标：
 * - 三选一互斥（INVALID_TARGET）、uid 有效且当前连接（STALE_UID）；
 * - CSS/语义选择器语法合法（INVALID_SELECTOR）、当前不可多义（SELECTION_AMBIGUOUS）；
 * - 允许选择器当前 0 命中（稍后创建的元素可在录制中出现）。
 */
export async function prepareTargets(
  resolver: ElementResolver,
  engineHandle: JSHandle,
  targets: Target[]
): Promise<PreparedTargets> {
  const specs: RenderTargetSpecInput[] = [];
  const fixedElements: Array<ElementHandle | null> = [];
  const infos: PreparedTarget[] = [];

  const norms = targets.map((target) => normalizeTargetSpec(target));
  for (let index = 0; index < norms.length; index++) {
    const norm = norms[index]!;
    if (norm.kind === 'uid') {
      const entry = await resolver.getSnapshotEntry(norm.uid);
      specs.push({ kind: 'uid', label: norm.label });
      infos.push({ index, kind: 'uid', label: norm.label, uid: norm.uid, initialCount: 1 });
      fixedElements.push(entry.handle);
    } else {
      specs.push({ kind: 'selector', selector: norm.selector, label: norm.label });
      infos.push({ index, kind: 'selector', label: norm.label, selector: norm.selector, initialCount: 0 });
      fixedElements.push(null);
    }
  }

  let probes: Array<{ index: number; label: string; count: number; error: string | null }>;
  try {
    probes = await withTimeout(
      (engineHandle as unknown as JSHandle<RenderEngine>).evaluate((engine, inputSpecs) => engine.probeTargets(inputSpecs), specs),
      10_000,
      () => new UserError('目标预校验超时', 'RENDER_TARGET_PRECHECK_TIMEOUT')
    );
  } catch (cause) {
    if (cause instanceof UserError) throw cause;
    throw new UserError(`目标预校验失败：${describeError(cause)}`, 'RENDER_TARGET_PRECHECK_FAILED');
  }

  for (const probe of probes) {
    const info = infos[probe.index];
    if (info?.kind !== 'selector') continue;
    if (probe.error) {
      throw new UserError(`选择器不合法：${info.label}（${probe.error}）`, 'INVALID_SELECTOR');
    }
    if (probe.count > 1) {
      throw new UserError(
        `目标当前命中 ${probe.count} 个元素（多义）：${info.label}；请收窄 selector 或用 uid（录制允许 0 命中稍后出现的元素，但不允许当前多义）`,
        'SELECTION_AMBIGUOUS'
      );
    }
    info.initialCount = probe.count;
  }

  return { specs, fixedElements, infos };
}
