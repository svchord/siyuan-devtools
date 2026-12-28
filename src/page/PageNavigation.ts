/**
 * 页面导航与文档级外观回放：navigate / waitFor / ready / settle / DOM 稳定等待，
 * 以及 documentAppearance 状态、显式导航与外部 load 的重放去重与失败重试。
 */
import type { Page } from 'playwright-core';
import { isSiyuanFrontendUrl, validateUrl } from '../config/url.ts';
import { ready, settle, waitForDomStable as waitForDomStableScript, type Density, type ThemeMode } from '../page-scripts/index.ts';
import type { OperationOptions } from '../types.ts';
import type { NavigateArgs, WaitForArgs } from '../tools/schemas/pages.ts';
import { UserError, describeError } from '../utils/errors.ts';
import { sleepWithSignal } from '../utils/async.ts';
import { dialogPolicy, type ActionFeedback, type PageActionRunner } from './actions/PageActionRunner.ts';
import type { AppearanceController } from './appearance/AppearanceController.ts';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface PageNavigationOptions {
  page: Page;
  actionRunner: PageActionRunner;
  appearance: AppearanceController;
  allowInsecure: boolean;
  checkNavigation?: ((url: string) => void) | undefined;
  /** 经 McpPage 公共入口延迟回调以复用门面统一的就绪等待，且不形成递归。 */
  maybeWaitForReady: (timeout: number, options?: OperationOptions) => Promise<void>;
}

export class PageNavigation {
  readonly #page: Page;
  readonly #actionRunner: PageActionRunner;
  readonly #appearance: AppearanceController;
  readonly #allowInsecure: boolean;
  readonly #checkNavigation: ((url: string) => void) | undefined;
  readonly #maybeWaitForReadyCallback: (timeout: number, options?: OperationOptions) => Promise<void>;
  #documentAppearance: Promise<void> | null = null;

  constructor(options: PageNavigationOptions) {
    this.#page = options.page;
    this.#actionRunner = options.actionRunner;
    this.#appearance = options.appearance;
    this.#allowInsecure = options.allowInsecure;
    this.#checkNavigation = options.checkNavigation;
    this.#maybeWaitForReadyCallback = options.maybeWaitForReady;
  }

  /** 当前文档的外观回放任务（未回放为 null）；供 waitSetup 判断是否需要等待。 */
  documentAppearanceTask(): Promise<void> | null {
    return this.#documentAppearance;
  }

  handleMainFrameNavigated(): void {
    this.#documentAppearance = null;
  }

  handleLoad(): void {
    const overrides = this.#appearance.overrides;
    if (!overrides.theme && !overrides.density && overrides.cpuThrottlingRate === null) return;
    void this.#applyAppearanceOverrides(true).catch(() => undefined);
  }

  async waitForDomStable(options: { signal?: AbortSignal } = {}): Promise<void> {
    options.signal?.throwIfAborted();
    await this.#page.evaluate(waitForDomStableScript, {});
    options.signal?.throwIfAborted();
  }

  async settle(): Promise<void> {
    await this.#page.evaluate(settle);
  }

  async maybeWaitForReady(timeout: number, options: OperationOptions = {}): Promise<void> {
    const current = this.#page.url();
    try {
      if (current && isSiyuanFrontendUrl(current)) {
        await this.#waitForReady(timeout, options);
      } else {
        await this.#page.waitForLoadState('domcontentloaded', { timeout });
      }
    } catch (cause) {
      if (cause instanceof UserError || options.signal?.aborted) throw cause;
      throw new UserError(`页面加载超时：${describeError(cause)}`, 'NAVIGATION_ERROR');
    }
  }

  async #waitForReady(timeout: number, options: OperationOptions = {}): Promise<void> {
    try {
      await this.#page.waitForFunction(ready, undefined, {
        timeout,
        polling: 100,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (cause) {
      if (options.signal?.aborted) throw cause;
      throw new UserError(`思源前端在 ${timeout}ms 内没有就绪：${describeError(cause)}`, 'READY_TIMEOUT');
    }
    await this.#page.evaluate(settle);
  }

  /** 应用调用方显式请求的外观 override（懒捕获 baseline；只记录传入的字段）。 */
  async applyInitialAppearance(theme: ThemeMode | null, density: Density | null): Promise<void> {
    if (theme === null && density === null) return;
    await this.#trackAppearance(this.#appearance.applyInitial(theme, density));
  }

  async #trackAppearance(task: Promise<void>): Promise<void> {
    this.#documentAppearance = task;
    try {
      await task;
    } catch (cause) {
      // load 超时后显式导航仍可重试。旧文档的失败不能清掉新文档的回放。
      if (this.#documentAppearance === task) this.#documentAppearance = null;
      throw cause;
    }
  }

  async #applyAppearanceOverrides(external = false): Promise<void> {
    if (this.#documentAppearance) return this.#documentAppearance;
    const run = async () => {
      if (external) {
        if (this.#page.isClosed() || !isSiyuanFrontendUrl(this.#page.url())) return;
        await this.#maybeWaitForReadyCallback(10_000);
        if (this.#documentAppearance !== task || this.#page.isClosed()) return;
      }
      await this.#appearance.reapplyOverrides();
    };
    const task = run();
    return this.#trackAppearance(task);
  }

  async navigate(
    args: NavigateArgs,
    options: OperationOptions = {}
  ): Promise<{ navigationType: string; feedback: ActionFeedback }> {
    const type = args.type ?? (args.url ? 'url' : 'reload');
    const timeout = args.timeout ?? 30_000;
    options.signal?.throwIfAborted();
    const { value, feedback } = await this.#actionRunner.run(
      async () => {
        if (type === 'url') {
          if (!args.url) throw new UserError('navigate_page 的 type=url 需要 url 参数', 'INVALID_ARGUMENT');
          const target = validateUrl(args.url, { allowInsecure: this.#allowInsecure });
          this.#checkNavigation?.(target);
          try {
            await this.#page.goto(target, { waitUntil: 'domcontentloaded', timeout });
          } catch (cause) {
            throw new UserError(`导航失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
          }
        } else {
          if (args.url) throw new UserError(`navigate_page 的 type=${type} 不接受 url 参数`, 'INVALID_ARGUMENT');
          this.#checkNavigation?.(this.#page.url());
          if (type === 'reload') {
            try {
              await this.#page.reload({ waitUntil: 'domcontentloaded', timeout });
            } catch (cause) {
              throw new UserError(`刷新失败：${describeError(cause)}`, 'NAVIGATION_ERROR');
            }
          } else {
            const response =
              type === 'back'
                ? await this.#page.goBack({ waitUntil: 'domcontentloaded', timeout })
                : await this.#page.goForward({ waitUntil: 'domcontentloaded', timeout });
            if (response === null) {
              throw new UserError(`没有可用的${type === 'back' ? '后退' : '前进'}历史`, 'NO_HISTORY');
            }
          }
        }
        this.#checkNavigation?.(this.#page.url());
        options.signal?.throwIfAborted();
        await this.#maybeWaitForReadyCallback(timeout, options);
        // 只回放调用方请求过的 override，不把打开页面时读到的现状强加回去。
        await this.#applyAppearanceOverrides();
        return type;
      },
      { waitFor: 'navigation', dialog: dialogPolicy(args), ...(options.signal ? { signal: options.signal } : {}) }
    );
    return { navigationType: value, feedback };
  }

  async waitFor(
    args: WaitForArgs,
    options: OperationOptions = {}
  ): Promise<{ ok: true; matched: string | null; text: string[]; visible: boolean }> {
    options.signal?.throwIfAborted();
    if (!args.text.length || args.text.some((text) => text.trim() === '')) {
      throw new UserError('wait_for 需要至少一个非空 text', 'INVALID_ARGUMENT');
    }
    const visible = args.visible === true;
    const timeout = args.timeout ?? 10_000;
    const deadline = Date.now() + timeout;
    const patterns = args.text.map((raw) => {
      const normalized = raw.replace(/\s+/g, ' ').trim();
      const source = escapeRegExp(normalized).replace(/ /g, '\\s+');
      return { raw, regex: new RegExp(source) };
    });

    while (true) {
      options.signal?.throwIfAborted();
      if (this.#page.isClosed()) {
        throw new UserError(`等待文本失败，页面已关闭：${args.text.join(' / ')}`, 'PAGE_CLOSED');
      }
      for (const frame of this.#page.frames()) {
        try {
          for (const pattern of patterns) {
            const base = frame.getByText(pattern.regex);
            const locator = visible ? base.filter({ visible: true }) : base;
            if ((await locator.count()) > 0) {
              await this.settle().catch(() => undefined);
              return { ok: true, matched: pattern.raw, text: args.text, visible };
            }
          }
        } catch (cause) {
          if (options.signal?.aborted) throw cause;
          if (this.#page.isClosed()) {
            throw new UserError(`等待文本失败，页面已关闭：${args.text.join(' / ')}`, 'PAGE_CLOSED');
          }
          const message = describeError(cause);
          // 轮询期间发生导航/执行上下文重建属于正常瞬态，下一轮继续；其余异常不伪装成超时。
          if (!/detached|execution context was destroyed|cannot find context|navigating/i.test(message)) {
            throw new UserError(`等待文本失败：${message}`, 'PAGE_ACTION_FAILED');
          }
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepWithSignal(Math.min(100, remaining), options.signal);
    }
    throw new UserError(`等待文本超时（${timeout}ms）：${args.text.join(' / ')}`, 'WAIT_TIMEOUT');
  }
}
