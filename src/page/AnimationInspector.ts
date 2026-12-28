/**
 * 动画枚举与控制（list_animations / control_animations）的 Node 侧封装。
 * 目标定位复用 ElementResolver（uid 快照句柄不误 dispose）；仅使用 Web Animations API，不接管任意 JS rAF 动画。
 */
import type { ElementHandle, JSHandle, Page } from 'playwright-core';
import {
  createAnimationEngine,
  type AnimationControlAction,
  type AnimationControlResult,
  type AnimationEngine,
  type AnimationListResult,
} from '../page-scripts/animations.ts';
import type { Target } from '../types.ts';
import { UserError, describeError } from '../utils/errors.ts';
import { withTimeout } from '../utils/util.ts';
import { hasTargetFields, type ElementResolver } from './ElementResolver.ts';

export interface ListAnimationsArgs extends Target {
  subtree?: boolean | undefined;
}

export interface ControlAnimationsArgs extends Target {
  subtree?: boolean | undefined;
  all?: boolean | undefined;
  action: AnimationControlAction;
  timeMs?: number | undefined;
  playbackRate?: number | undefined;
}

export class AnimationInspector {
  readonly #page: Page;
  readonly #pageId: number;
  readonly #resolver: ElementResolver;

  constructor(options: { page: Page; pageId: number; resolver: ElementResolver }) {
    this.#page = options.page;
    this.#pageId = options.pageId;
    this.#resolver = options.resolver;
  }

  async #withEngineCall<T>(
    call: (engine: JSHandle) => Promise<T>,
    options: { signal?: AbortSignal }
  ): Promise<T> {
    const engineHandle: JSHandle = await withTimeout(
      this.#page.evaluateHandle(createAnimationEngine),
      15_000,
      () => new UserError('动画引擎初始化超时', 'ANIMATION_QUERY_TIMEOUT')
    );
    try {
      options.signal?.throwIfAborted();
      return await call(engineHandle);
    } finally {
      await engineHandle.dispose().catch(() => undefined);
    }
  }

  async #resolveScopeElement(target: Target | null): Promise<{
    element: Element | null;
    ownedHandle: ElementHandle | null;
    scopeLabel: string;
  }> {
    if (!target) return { element: null, ownedHandle: null, scopeLabel: 'document（全部动画）' };
    const resolved = await this.#resolver.resolveTarget(target);
    if (resolved.kind === 'snapshot') {
      return { element: resolved.handle as unknown as Element, ownedHandle: null, scopeLabel: resolved.label };
    }
    const handle = await resolved.locator.elementHandle();
    if (!handle) throw new UserError(`找不到元素：${resolved.label}`, 'ELEMENT_NOT_FOUND');
    return { element: handle as unknown as Element, ownedHandle: handle, scopeLabel: resolved.label };
  }

  async list(args: ListAnimationsArgs, options: { signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const hasTarget = hasTargetFields(args);
    const subtree = hasTarget ? args.subtree === true : true;
    const target: Target | null = hasTarget
      ? { uid: args.uid, selector: args.selector, blockId: args.blockId, dataType: args.dataType, dataSubtype: args.dataSubtype }
      : null;

    let ownedHandle: ElementHandle | null = null;
    try {
      const scope = await this.#resolveScopeElement(target);
      ownedHandle = scope.ownedHandle;
      const value: AnimationListResult = await this.#withEngineCall(async (engineHandle) => {
        const typed = engineHandle as unknown as {
          evaluate(cb: (engine: AnimationEngine, payload: { element: Element | null; subtree: boolean; scopeLabel: string; maxItems: number }) => AnimationListResult, payload: { element: Element | null; subtree: boolean; scopeLabel: string; maxItems: number }): Promise<AnimationListResult>;
        };
        return await withTimeout(
          typed.evaluate(
            (engine, payload) => engine.list(payload),
            { element: scope.element, subtree, scopeLabel: scope.scopeLabel, maxItems: 200 }
          ),
          15_000,
          () => new UserError('list_animations 执行超时', 'ANIMATION_QUERY_TIMEOUT')
        );
      }, options);

      options.signal?.throwIfAborted();
      return {
        ok: true,
        pageId: this.#pageId,
        target: hasTarget ? scope.scopeLabel : null,
        subtree,
        scope: hasTarget ? scope.scopeLabel : value.scope,
        count: value.count,
        totalCount: value.totalCount,
        truncated: value.truncated,
        animations: value.animations,
        note:
          '覆盖 WAAPI 可表示的 CSS animation / CSS transition / element.animate 动画；不含任意 JS 自绘 rAF 循环。durationMs/iterations 遇到无限时为 null 并标 infiniteDuration/iterationsInfinite。',
      };
    } catch (cause) {
      options.signal?.throwIfAborted();
      if (cause instanceof UserError) throw cause;
      throw new UserError(`list_animations 失败：${describeError(cause)}`, 'ANIMATION_QUERY_FAILED');
    } finally {
      if (ownedHandle) await ownedHandle.dispose().catch(() => undefined);
    }
  }

  async control(args: ControlAnimationsArgs, options: { signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const hasTarget = hasTargetFields(args);
    const all = args.all === true;
    if (all && hasTarget) {
      throw new UserError('all:true 与目标字段（uid/selector/blockId/...）互斥', 'INVALID_ARGUMENT');
    }
    if (!all && !hasTarget) {
      throw new UserError(
        'control_animations 需要明确目标字段，或显式传 all:true 控制全页动画（防止误改整个页面）',
        'INVALID_TARGET'
      );
    }
    const action = args.action;
    if (!['pause', 'resume', 'seek', 'setPlaybackRate'].includes(action)) {
      throw new UserError(`未知 action：${String(action)}`, 'INVALID_ARGUMENT');
    }
    if (action === 'seek') {
      if (typeof args.timeMs !== 'number' || !Number.isFinite(args.timeMs) || args.timeMs < 0) {
        throw new UserError('action=seek 需要 timeMs（>=0 的有限毫秒数）', 'INVALID_ARGUMENT');
      }
      if (args.playbackRate !== undefined) {
        throw new UserError('action=seek 不接受 playbackRate（如需调速请单独 setPlaybackRate）', 'INVALID_ARGUMENT');
      }
    } else if (action === 'setPlaybackRate') {
      if (
        typeof args.playbackRate !== 'number' ||
        !Number.isFinite(args.playbackRate) ||
        args.playbackRate <= 0 ||
        args.playbackRate > 100
      ) {
        throw new UserError('action=setPlaybackRate 需要 playbackRate（0 < playbackRate <= 100 的有限数）', 'INVALID_ARGUMENT');
      }
      if (args.timeMs !== undefined) {
        throw new UserError('action=setPlaybackRate 不接受 timeMs', 'INVALID_ARGUMENT');
      }
    } else if (args.timeMs !== undefined || args.playbackRate !== undefined) {
      throw new UserError(`action=${action} 不接受 timeMs / playbackRate 参数`, 'INVALID_ARGUMENT');
    }

    const subtree = hasTarget ? args.subtree === true : false;
    const target: Target | null = hasTarget
      ? { uid: args.uid, selector: args.selector, blockId: args.blockId, dataType: args.dataType, dataSubtype: args.dataSubtype }
      : null;

    let ownedHandle: ElementHandle | null = null;
    try {
      const scope = await this.#resolveScopeElement(target);
      ownedHandle = scope.ownedHandle;
      const value: AnimationControlResult = await this.#withEngineCall(async (engineHandle) => {
        const typed = engineHandle as unknown as {
          evaluate(cb: (engine: AnimationEngine, payload: { element: Element | null; subtree: boolean; action: AnimationControlAction; timeMs?: number; playbackRate?: number; scopeLabel: string }) => AnimationControlResult, payload: { element: Element | null; subtree: boolean; action: AnimationControlAction; timeMs?: number; playbackRate?: number; scopeLabel: string }): Promise<AnimationControlResult>;
        };
        return await withTimeout(
          typed.evaluate(
            (engine, payload) => engine.control(payload),
            {
              element: scope.element,
              subtree: all ? true : subtree,
              action,
              ...(args.timeMs !== undefined ? { timeMs: args.timeMs } : {}),
              ...(args.playbackRate !== undefined ? { playbackRate: args.playbackRate } : {}),
              scopeLabel: all ? 'document (all:true)' : scope.scopeLabel,
            }
          ),
          15_000,
          () => new UserError('control_animations 执行超时', 'ANIMATION_CONTROL_TIMEOUT')
        );
      }, options);

      options.signal?.throwIfAborted();
      const { ok, ...rest } = value;
      return {
        ...rest,
        ok: ok && rest.failuresTotal === 0,
        pageId: this.#pageId,
        target: all ? 'all' : scope.scopeLabel,
      };
    } catch (cause) {
      options.signal?.throwIfAborted();
      if (cause instanceof UserError) throw cause;
      throw new UserError(`control_animations 失败：${describeError(cause)}`, 'ANIMATION_CONTROL_FAILED');
    } finally {
      if (ownedHandle) await ownedHandle.dispose().catch(() => undefined);
    }
  }
}
