/**
 * 即时可见性/裁剪诊断（get_visibility_diagnostics）：
 * 复用 createRenderEngine 的静态测量代码，不走 settle、不滚动；读取后立即释放临时句柄。
 */
import type { ElementHandle, Page } from 'playwright-core';
import type { RenderEngine, RenderIncludeKind } from '../../page-scripts/rendering.ts';
import type { GetVisibilityDiagnosticsArgs } from '../../tools/schemas/rendering.ts';
import { UserError, describeError } from '../../utils/errors.ts';
import { withTimeout } from '../../utils/async.ts';
import type { ElementResolver } from '../ElementResolver.ts';
import { createEngineHandle } from './renderHelpers.ts';

export interface VisibilityInspectorOptions {
  page: Page;
  pageId: number;
  resolver: ElementResolver;
}

export class VisibilityInspector {
  readonly #page: Page;
  readonly #pageId: number;
  readonly #resolver: ElementResolver;

  constructor(options: VisibilityInspectorOptions) {
    this.#page = options.page;
    this.#pageId = options.pageId;
    this.#resolver = options.resolver;
  }

  async inspect(
    args: GetVisibilityDiagnosticsArgs,
    options: { signal?: AbortSignal } = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    // 显式投影 5 个目标字段，既不把 pageId 带进反馈，也保持原响应 target 形状不变。
    const target = {
      uid: args.uid,
      selector: args.selector,
      blockId: args.blockId,
      dataType: args.dataType,
      dataSubtype: args.dataSubtype,
    };
    let handle: ElementHandle | null = null;
    let ownsHandle = false;
    let engineHandle: import('playwright-core').JSHandle | null = null;
    try {
      const resolved = await this.#resolver.resolveTarget(target);
      if (resolved.kind === 'snapshot') {
        // SnapshotStore 持有句柄，本工具绝不 dispose。
        handle = resolved.handle;
      } else {
        handle = await resolved.locator.elementHandle();
        ownsHandle = true;
        if (!handle) {
          throw new UserError(`找不到元素：${resolved.label}`, 'ELEMENT_NOT_FOUND');
        }
      }
      options.signal?.throwIfAborted();
      engineHandle = await createEngineHandle(this.#page);
      const include: RenderIncludeKind[] = ['geometry', 'visibility', 'clipping', 'animations', 'occlusion'];
      const evalEngine = (
        engineHandle as unknown as {
          evaluate<R, A>(fn: (on: RenderEngine, arg: A) => R, arg: A): Promise<R>;
        }
      ).evaluate.bind(engineHandle);
      const raw = await withTimeout(
        evalEngine(
          (engine, payload: { els: Element[]; opts: { include: RenderIncludeKind[]; includeAncestors: boolean } }) => {
            const [measurement] = engine.measureElements(payload.els, payload.opts);
            return {
              measurement,
              viewport: { width: window.innerWidth, height: window.innerHeight },
              now: performance.now(),
              timeOrigin: performance.timeOrigin,
            };
          },
          {
            els: [handle as unknown as Element],
            opts: { include, includeAncestors: args.includeAncestors === true },
          }
        ),
        15_000,
        () => new UserError('可见性测量超时', 'VISIBILITY_DIAGNOSTICS_TIMEOUT')
      );
      options.signal?.throwIfAborted();
      const { measurement, viewport, now, timeOrigin } = raw as unknown as {
        measurement: Record<string, unknown>;
        viewport: { width: number; height: number };
        now: number;
        timeOrigin: number;
      };
      return {
        ok: true,
        pageId: this.#pageId,
        url: this.#page.url(),
        target,
        includeAncestors: args.includeAncestors === true,
        measuredAt: { epochMs: Date.now(), perfNowMs: now, timeOrigin },
        viewport,
        ...measurement,
        note:
          '即时静态测量：未 settle、未滚动、未修改页面。occlusion 是 elementsFromPoint 抽样启发式（与裁剪独立）；clip-path/mask/圆角/3D 变换等疑点见 suspectedEffects 与 limitations，非因果结论。',
      };
    } catch (cause) {
      options.signal?.throwIfAborted();
      if (cause instanceof UserError) throw cause;
      throw new UserError(`可见性诊断失败：${describeError(cause)}`, 'VISIBILITY_DIAGNOSTICS_FAILED');
    } finally {
      if (engineHandle) await engineHandle.dispose().catch(() => undefined);
      if (ownsHandle && handle) await handle.dispose().catch(() => undefined);
    }
  }
}
