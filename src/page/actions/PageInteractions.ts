/**
 * 页面交互动作：click/hover/fill/pressKey/drag/typeText/uploadFile。
 * 复用 PageActionRunner 的事件反馈与稳定等待，动作目标统一交给 ElementResolver 解析。
 */
import { stat } from 'node:fs/promises';
import type { ElementHandle, Page } from 'playwright-core';
import type { OperationOptions } from '../../types.ts';
import type { DialogFieldsArgs, Target } from '../../tools/schemas/shared.ts';
import type {
  ClickArgs,
  DragArgs,
  FillArgs,
  HoverArgs,
  PressKeyArgs,
  TypeTextArgs,
  UploadFileArgs,
} from '../../tools/schemas/input.ts';
import { UserError } from '../../utils/errors.ts';
import type { PathPolicy } from '../../utils/path-policy.ts';
import { hasTargetFields, type ElementResolver, type ResolvedTarget } from '../ElementResolver.ts';
import type { BuiltSnapshot, SnapshotBuildOptions } from '../snapshot/SnapshotBuilder.ts';
import {
  dialogPolicy,
  formatActionFeedback,
  type PageActionRunner,
  type WaitStrategy,
} from './PageActionRunner.ts';

export interface PageInteractionsOptions {
  page: Page;
  resolver: ElementResolver;
  actionRunner: PageActionRunner;
  pathPolicy: PathPolicy;
  buildSnapshot: (options: SnapshotBuildOptions) => Promise<BuiltSnapshot>;
}

type TargetActionArgs = Target & DialogFieldsArgs & { includeSnapshot?: boolean | undefined };

interface RunActionOptions {
  waitFor: WaitStrategy;
  includeSnapshot?: boolean | undefined;
  args: DialogFieldsArgs;
  signal?: AbortSignal | undefined;
}

export class PageInteractions {
  readonly #page: Page;
  readonly #resolver: ElementResolver;
  readonly #actionRunner: PageActionRunner;
  readonly #pathPolicy: PathPolicy;
  readonly #buildSnapshot: PageInteractionsOptions['buildSnapshot'];

  constructor(options: PageInteractionsOptions) {
    this.#page = options.page;
    this.#resolver = options.resolver;
    this.#actionRunner = options.actionRunner;
    this.#pathPolicy = options.pathPolicy;
    this.#buildSnapshot = options.buildSnapshot;
  }

  async #runAction<T>(
    action: () => Promise<T>,
    options: RunActionOptions,
    extra?: Record<string, unknown> | ((value: T) => Record<string, unknown>)
  ): Promise<Record<string, unknown>> {
    const { value, feedback } = await this.#actionRunner.run(action, {
      waitFor: options.waitFor,
      dialog: dialogPolicy(options.args),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const extras = typeof extra === 'function' ? extra(value) : (extra ?? {});
    const base = { ok: true, ...extras, ...formatActionFeedback(feedback) };
    if (!options.includeSnapshot) return base;
    // 动作后刚做过视觉等待时不再重复等待一次；传递 signal 以便快照内部尽快响应取消，但仍 await 到底层结束再释放 guard。
    const snapshot = await this.#buildSnapshot({
      skipSettle: options.waitFor === 'visual',
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return { ...base, snapshot: snapshot.text, snapshotCount: snapshot.count, snapshotTruncated: snapshot.truncated };
  }

  async #runTargetAction<T>(
    args: TargetActionArgs,
    options: OperationOptions,
    action: (target: ResolvedTarget) => Promise<T>,
    extra?: Record<string, unknown> | ((value: T) => Record<string, unknown>)
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const target = await this.#resolver.resolveTarget(args);
    const waitFor: WaitStrategy = args.includeSnapshot ? 'visual' : 'dom';
    return this.#runAction(() => action(target), { waitFor, includeSnapshot: args.includeSnapshot, args, signal: options.signal }, extra);
  }

  async click(args: ClickArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    const clickOptions = {
      button: args.button ?? 'left',
      clickCount: args.dblClick ? 2 : 1,
      ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
    };
    return this.#runTargetAction(args, options, async (target) => {
      if (target.kind === 'snapshot') await target.handle.click(clickOptions);
      else await target.locator.click(clickOptions);
    });
  }

  async hover(args: HoverArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    const hoverOptions = args.timeout === undefined ? {} : { timeout: args.timeout };
    return this.#runTargetAction(args, options, async (target) => {
      if (target.kind === 'snapshot') await target.handle.hover(hoverOptions);
      else await target.locator.hover(hoverOptions);
    });
  }

  async fill(args: FillArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    const actionOptions = args.timeout === undefined ? {} : { timeout: args.timeout };
    return this.#runTargetAction(args, options, async (target) => {
      const tag =
        target.kind === 'snapshot'
          ? await target.handle.evaluate((el: Element) => el.tagName.toLowerCase())
          : await target.locator.evaluate((el: Element) => el.tagName.toLowerCase());
      if (tag === 'select') {
        if (target.kind === 'snapshot') await target.handle.selectOption(args.value, actionOptions);
        else await target.locator.selectOption(args.value, actionOptions);
      } else if (target.kind === 'snapshot') {
        await target.handle.fill(args.value, actionOptions);
      } else {
        await target.locator.fill(args.value, actionOptions);
      }
    });
  }

  async pressKey(args: PressKeyArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    if (!args.key) throw new UserError('press_key 需要 key，如 Enter / Control+A', 'INVALID_ARGUMENT');
    return this.#runAction(() => this.#page.keyboard.press(args.key), {
      waitFor: 'dom',
      args,
      signal: options.signal,
    });
  }

  async drag(args: DragArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const fromTarget = await this.#resolver.resolveTarget(args.from);
    const toTarget = await this.#resolver.resolveTarget(args.to);
    const fromLocator = fromTarget.kind === 'selector' ? fromTarget.locator : null;
    const toLocator = toTarget.kind === 'selector' ? toTarget.locator : null;
    return this.#runAction(
      async () => {
        if (fromLocator && toLocator) {
          await fromLocator.dragTo(toLocator, args.timeout === undefined ? {} : { timeout: args.timeout });
          return;
        }
        // uid/混合目标用句柄包围盒驱动鼠标，避免把 uid 反推 CSS selector（支持 shadow DOM）。
        let fromHandle: ElementHandle | null = null;
        let toHandle: ElementHandle | null = null;
        let mouseDown = false;
        try {
          fromHandle = await this.#targetHandle(fromTarget);
          toHandle = await this.#targetHandle(toTarget);
          if (!fromHandle || !toHandle) {
            throw new UserError('拖拽目标句柄已失效，请重新 take_snapshot', 'STALE_UID');
          }
          const fromBox = await fromHandle.boundingBox();
          const toBox = await toHandle.boundingBox();
          if (!fromBox || !toBox) throw new UserError('拖拽目标当前不可见或尺寸为 0', 'PAGE_ACTION_FAILED');
          const sx = fromBox.x + fromBox.width / 2;
          const sy = fromBox.y + fromBox.height / 2;
          const tx = toBox.x + toBox.width / 2;
          const ty = toBox.y + toBox.height / 2;
          await this.#page.mouse.move(sx, sy);
          await this.#page.mouse.down();
          mouseDown = true;
          await this.#page.mouse.move((sx + tx) / 2, (sy + ty) / 2, { steps: 5 });
          await this.#page.mouse.move(tx, ty, { steps: 10 });
          await this.#page.mouse.up();
          mouseDown = false;
        } catch (cause) {
          // mouse.down 后失败时尽力释放按键，释放失败不能覆盖原始错误。
          if (mouseDown) await this.#page.mouse.up().catch(() => undefined);
          throw cause;
        } finally {
          // 只释放本次 selector 新建的临时句柄；借用快照的 uid 句柄绝不 dispose。
          if (fromTarget.kind === 'selector' && fromHandle) await fromHandle.dispose().catch(() => undefined);
          if (toTarget.kind === 'selector' && toHandle) await toHandle.dispose().catch(() => undefined);
        }
      },
      { waitFor: 'dom', args, signal: options.signal }
    );
  }

  /** 用键盘逐键输入；不传目标时输入到当前焦点元素（适合 Protyle 富文本）。 */
  async typeText(args: TypeTextArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    if (!args.text) throw new UserError('type_text 的 text 不能为空', 'INVALID_ARGUMENT');
    const target = hasTargetFields(args) ? await this.#resolver.resolveTarget(args) : null;
    const waitFor: WaitStrategy = args.includeSnapshot ? 'visual' : 'dom';
    return this.#runAction(
      async () => {
        if (target) {
          const clickOptions = args.timeout === undefined ? {} : { timeout: args.timeout };
          if (target.kind === 'snapshot') await target.handle.click(clickOptions);
          else await target.locator.click(clickOptions);
        }
        await this.#page.keyboard.type(args.text, args.delay === undefined ? {} : { delay: args.delay });
      },
      { waitFor, includeSnapshot: args.includeSnapshot, args, signal: options.signal },
      { typed: args.text.length }
    );
  }

  /** 上传本地文件到 input[type=file]，或点击目标触发 filechooser 后选择文件。 */
  async uploadFile(args: UploadFileArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const target = await this.#resolver.resolveTarget(args);
    if (!args.files.length) throw new UserError('upload_file 至少需要一个文件路径', 'INVALID_ARGUMENT');
    const resolvedFiles: string[] = [];
    for (const file of args.files) {
      const resolved = this.#pathPolicy.resolve(file, 'read');
      const info = await stat(resolved).catch(() => null);
      if (!info || !info.isFile()) {
        throw new UserError(`上传文件不存在或不是普通文件：${file}`, 'FILE_NOT_FOUND');
      }
      resolvedFiles.push(resolved);
    }
    const timeout = args.timeout ?? 30_000;
    let mode: 'input' | 'filechooser' = 'input';
    return this.#runAction(
      async () => {
        const isInputFile = await (target.kind === 'snapshot'
          ? target.handle.evaluate(
              (el: Element) => el.tagName.toLowerCase() === 'input' && (el as HTMLInputElement).type === 'file'
            )
          : target.locator.evaluate(
              (el: Element) => el.tagName.toLowerCase() === 'input' && (el as HTMLInputElement).type === 'file'
            ));
        if (isInputFile) {
          mode = 'input';
          const optionsArg = { timeout };
          if (target.kind === 'snapshot') await target.handle.setInputFiles(resolvedFiles, optionsArg);
          else await target.locator.setInputFiles(resolvedFiles, optionsArg);
          return;
        }
        mode = 'filechooser';
        const chooserPromise = this.#page.waitForEvent('filechooser', { timeout });
        // 创建后立即接管 chooser 失败，防止 click 尚未返回时先超时 reject 产生 unhandledRejection。
        void chooserPromise.catch(() => undefined);
        if (target.kind === 'snapshot') await target.handle.click({ timeout });
        else await target.locator.click({ timeout });
        const chooser = await chooserPromise;
        await chooser.setFiles(resolvedFiles, { timeout });
      },
      { waitFor: args.includeSnapshot ? 'visual' : 'dom', includeSnapshot: args.includeSnapshot, args, signal: options.signal },
      () => ({ mode, count: resolvedFiles.length })
    );
  }

  #targetHandle(target: ResolvedTarget): Promise<ElementHandle | null> {
    return target.kind === 'snapshot' ? Promise.resolve(target.handle) : target.locator.elementHandle();
  }
}
