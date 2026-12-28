/**
 * 页面动作执行器：在动作执行期间统一观察导航、弹窗、新页面与控制台错误，
 * 并按显式声明的等待策略等待 DOM 稳定 / 视觉落定。
 */
import type { Frame, Page } from 'playwright-core';
import type { ConsoleMessage, DialogPolicy, DialogRecord } from '../../types.ts';
import type { DialogFieldsArgs } from '../../tools/schemas/shared.ts';

/** - none：不等待；dom：DOM 静默窗口；visual：DOM 静默 + 双 rAF/字体/动画落定；navigation：由导航流程自行等待 */
export type WaitStrategy = 'none' | 'dom' | 'visual' | 'navigation';

export interface OpenedPageInfo {
  pageId: number;
  url: string;
}

/** 内部页面快照候选项：携带 Playwright Page 仅供核对 opener 归属，绝不直接放进动作反馈。 */
export interface KnownPageCandidate extends OpenedPageInfo {
  page: Page;
}

export interface ActionFeedback {
  navigation?: { url: string };
  openedPages?: OpenedPageInfo[];
  dialogs?: DialogRecord[];
  consoleErrors?: ConsoleMessage[];
}

/** 将调用方的 dialogPolicy/promptText 转成 DialogCollector 策略；默认 dismiss。 */
export function dialogPolicy(args: DialogFieldsArgs): DialogPolicy {
  if (args.dialogPolicy === 'accept') {
    return { accept: true, ...(args.promptText !== undefined ? { promptText: args.promptText } : {}) };
  }
  return { accept: false };
}

export function formatActionFeedback(feedback: ActionFeedback): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (feedback.navigation) result.navigation = feedback.navigation;
  if (feedback.openedPages?.length) result.openedPages = feedback.openedPages;
  if (feedback.dialogs?.length) result.dialogs = feedback.dialogs;
  if (feedback.consoleErrors?.length) result.consoleErrors = feedback.consoleErrors;
  return result;
}

export interface PageActionRunnerHooks {
  /** 把 popup / window.open 新页面注册为 MCP 页面，并返回其 pageId 与 URL。 */
  adoptPopup?: (page: Page) => Promise<OpenedPageInfo | null>;
  /** 当前已跟踪页面候选快照（含内部 Page 供核对归属），用于动作结束后找出本动作新打开的页面。 */
  listKnownPages?: () => KnownPageCandidate[];
  /** 订阅页面新产生的 console 消息。 */
  subscribeConsole?: (listener: (message: ConsoleMessage) => void) => () => void;
  /** 动作期间覆盖 dialog 处理策略（null 恢复 manual）；返回恢复原策略的函数。 */
  setDialogPolicy?: (policy: DialogPolicy | null) => () => void;
  /** 订阅动作期间产生的 dialog 记录。 */
  subscribeDialog?: (listener: (record: DialogRecord) => void) => () => void;
  /** 等待已触发的 dialog accept/dismiss 完成，确保反馈中的 outcome 已落定。 */
  flushDialogs?: () => Promise<void>;
  /** 页面内 DOM 稳定等待（MutationObserver 静默窗口）。 */
  waitForDomStable?: (options?: { signal?: AbortSignal }) => Promise<void>;
  /** 页面内视觉稳定等待（settle：字体/有限动画/双 rAF）。 */
  waitForVisualStable?: () => Promise<void>;
}

export interface RunActionOptions {
  waitFor?: WaitStrategy;
  dialog?: DialogPolicy;
  signal?: AbortSignal;
}

export interface ActionRunResult<T> {
  value: T;
  feedback: ActionFeedback;
}

export class PageActionRunner {
  readonly #page: Page;
  readonly #hooks: PageActionRunnerHooks;

  constructor(page: Page, hooks: PageActionRunnerHooks = {}) {
    this.#page = page;
    this.#hooks = hooks;
  }

  async run<T>(action: () => Promise<T>, options: RunActionOptions = {}): Promise<ActionRunResult<T>> {
    const signal = options.signal;
    signal?.throwIfAborted();

    const dialogs: DialogRecord[] = [];
    const navigationRef: { current?: { url: string } } = {};
    const popupPromises: Array<Promise<OpenedPageInfo | null>> = [];
    const consoleErrors: ConsoleMessage[] = [];

    const beforePages = this.#hooks.listKnownPages?.() ?? [];
    const beforeIds = new Set(beforePages.map((page) => page.pageId));

    const onFrameNavigated = (frame: Frame): void => {
      let isMainFrame = false;
      try {
        isMainFrame = frame === this.#page.mainFrame();
      } catch {
        isMainFrame = false;
      }
      if (isMainFrame) navigationRef.current = { url: frame.url() };
    };
    const onPopup = (popup: Page): void => {
      const adopt = this.#hooks.adoptPopup;
      if (!adopt) return;
      const pending = adopt(popup).catch(() => null);
      popupPromises.push(pending);
    };
    const unsubscribeConsole = this.#hooks.subscribeConsole?.((message) => {
      if (message.type === 'error') consoleErrors.push(message);
    });
    const restoreDialogPolicy = this.#hooks.setDialogPolicy?.(options.dialog ?? { accept: false });
    const unsubscribeDialog = this.#hooks.subscribeDialog?.((record) => dialogs.push(record));

    const canListen = typeof this.#page.on === 'function';
    if (canListen) {
      this.#page.on('framenavigated', onFrameNavigated);
      this.#page.on('popup', onPopup);
    }
    try {
      const value = await action();
      signal?.throwIfAborted();
      await this.#wait(options.waitFor ?? 'dom', signal);
      signal?.throwIfAborted();
      const popupResults = await Promise.allSettled(popupPromises);
      await this.#hooks.flushDialogs?.();
      signal?.throwIfAborted();

      // 本页 popup 事件确证的页面按 pageId 去重，并显式投影为 {pageId,url}，不带任何 Page 句柄。
      const confirmedByPopup = new Map<number, OpenedPageInfo>();
      for (const settled of popupResults) {
        if (settled.status === 'fulfilled' && settled.value && !confirmedByPopup.has(settled.value.pageId)) {
          confirmedByPopup.set(settled.value.pageId, {
            pageId: settled.value.pageId,
            url: settled.value.url,
          });
        }
      }

      const afterPages = this.#hooks.listKnownPages?.() ?? [];
      const openedPages: OpenedPageInfo[] = [];
      const seenIds = new Set<number>();
      for (const candidate of afterPages) {
        // 全局新增差集不能直接当作本动作开页：旧页与已确证页不查 opener，只补充非重复且 opener===本页的子页。
        if (beforeIds.has(candidate.pageId) || confirmedByPopup.has(candidate.pageId) || seenIds.has(candidate.pageId)) continue;
        seenIds.add(candidate.pageId);
        if (!candidate.page || typeof candidate.page.opener !== 'function') continue;
        let opener: Page | null = null;
        try {
          if (candidate.page.isClosed()) continue;
          opener = await candidate.page.opener();
        } catch {
          signal?.throwIfAborted();
          continue;
        }
        signal?.throwIfAborted();
        if (opener !== this.#page) continue;
        openedPages.push({ pageId: candidate.pageId, url: candidate.url });
      }
      openedPages.push(...confirmedByPopup.values());

      const feedback: ActionFeedback = {};
      if (navigationRef.current) feedback.navigation = navigationRef.current;
      if (openedPages.length > 0) feedback.openedPages = openedPages;
      if (dialogs.length > 0) feedback.dialogs = dialogs;
      if (consoleErrors.length > 0) feedback.consoleErrors = consoleErrors;
      return { value, feedback };
    } finally {
      unsubscribeDialog?.();
      restoreDialogPolicy?.();
      unsubscribeConsole?.();
      if (canListen) {
        this.#page.off('framenavigated', onFrameNavigated);
        this.#page.off('popup', onPopup);
      }
    }
  }

  async #wait(strategy: WaitStrategy, signal?: AbortSignal): Promise<void> {
    if (strategy === 'none' || strategy === 'navigation') return;
    signal?.throwIfAborted();
    try {
      await this.#hooks.waitForDomStable?.(signal ? { signal } : {});
      signal?.throwIfAborted();
      if (strategy === 'visual') {
        await this.#hooks.waitForVisualStable?.();
        signal?.throwIfAborted();
      }
    } catch (cause) {
      // 等待稳定是尽力而为：动作已成功时，页面正在导航/重载导致的 evaluate 失败不应把动作判为失败。
      if (signal?.aborted) throw cause;
    }
  }
}