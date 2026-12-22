/** 页面事件收集器：参考 Chrome DevTools MCP 的 PageCollector 拆分。 */
import type { ConsoleMessage as PlaywrightConsoleMessage, Frame, Page } from 'playwright-core';
import type { ConsoleMessage } from '../types.ts';

export class PageCollector<T> {
  protected readonly page: Page;
  protected items: T[] = [];
  protected readonly maxItems: number;

  constructor(page: Page, options: { maxItems?: number } = {}) {
    this.page = page;
    this.maxItems = options.maxItems ?? 300;
  }

  protected push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.maxItems) this.items.splice(0, this.items.length - this.maxItems);
  }

  protected clear(): void {
    this.items.length = 0;
  }

  getData(): T[] {
    return this.items;
  }

  dispose(): void {}
}

function consoleType(raw: string): ConsoleMessage['type'] {
  return raw === 'error'
    ? 'error'
    : raw === 'warning'
      ? 'warning'
      : raw === 'debug'
        ? 'debug'
        : raw === 'info'
          ? 'info'
          : 'log';
}

/** 收集 console 与 pageerror；主 frame 导航时清空，只保留当前文档消息。 */
export class ConsoleCollector extends PageCollector<ConsoleMessage> {
  private readonly listeners = new Set<(message: ConsoleMessage) => void>();

  /** 订阅新产生的 console 消息（用于动作反馈里的 consoleErrors）；返回取消订阅函数。 */
  onMessage(listener: (message: ConsoleMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(message: ConsoleMessage): void {
    for (const listener of this.listeners) {
      try {
        listener(message);
      } catch {
        // 订阅者异常不影响 console 收集。
      }
    }
  }

  private readonly onConsole = (message: PlaywrightConsoleMessage): void => {
    const location = message.location();
    const item: ConsoleMessage = {
      type: consoleType(message.type()),
      text: message.text(),
      url: location.url || null,
      line: typeof location.lineNumber === 'number' ? location.lineNumber : null,
    };
    this.push(item);
    this.emit(item);
  };

  private readonly onPageError = (error: Error): void => {
    const item: ConsoleMessage = { type: 'error', text: error.message, url: null, line: null };
    this.push(item);
    this.emit(item);
  };

  private readonly onFrameNavigated = (frame: Frame): void => {
    if (frame === this.page.mainFrame()) this.clear();
  };

  constructor(page: Page, maxItems = 300) {
    super(page, { maxItems });
    page.on('console', this.onConsole);
    page.on('pageerror', this.onPageError);
    page.on('framenavigated', this.onFrameNavigated);
  }

  override dispose(): void {
    this.page.off('console', this.onConsole);
    this.page.off('pageerror', this.onPageError);
    this.page.off('framenavigated', this.onFrameNavigated);
    this.listeners.clear();
    this.clear();
  }
}