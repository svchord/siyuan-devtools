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

/** 收集 console 与 pageerror；主 frame 导航时清空，只保留当前文档消息，ID 继续单调递增。 */
export class ConsoleCollector extends PageCollector<ConsoleMessage> {
  private readonly listeners = new Set<(message: ConsoleMessage) => void>();
  private nextId = 1;
  private disposed = false;

  /** 订阅新产生的 console 消息（用于动作反馈里的 consoleErrors）；返回取消订阅函数。 */
  onMessage(listener: (message: ConsoleMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getById(id: number): ConsoleMessage | undefined {
    return this.items.find((message) => message.id === id);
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

  /** 异步提取参数预览与 Error 堆栈；不阻塞 console 事件和动作反馈。 */
  private async enrichArgs(item: ConsoleMessage, handles: ReturnType<PlaywrightConsoleMessage['args']>): Promise<void> {
    try {
      for (const handle of handles) {
        try {
          const info = (await handle.evaluate((value: unknown) => {
            const record = value as { stack?: unknown; name?: unknown } | null;
            let stack: string | null = null;
            if (value instanceof Error) stack = value.stack ?? null;
            else if (record && typeof record === 'object' && typeof record.stack === 'string' && typeof record.name === 'string') {
              stack = record.stack;
            }
            let preview: string;
            if (typeof value === 'string') preview = value;
            else if (value === null) preview = 'null';
            else if (value === undefined) preview = 'undefined';
            else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') preview = String(value);
            else if (typeof value === 'function') preview = `[Function ${(value as { name?: string }).name || 'anonymous'}]`;
            else {
              try {
                const json = JSON.stringify(value);
                preview = json === undefined ? String(value) : json;
              } catch {
                preview = String(value);
              }
            }
            if (preview.length > 500) preview = `${preview.slice(0, 500)}…`;
            return { stack, preview };
          })) as { stack: string | null; preview: string } | null;
          if (!this.disposed && info) {
            if (!item.stack && typeof info.stack === 'string') item.stack = info.stack;
            if (typeof info.preview === 'string' && item.args.length < 20) item.args.push(info.preview);
          }
        } catch {
          // 取不到参数详情时保留基础消息。
        } finally {
          await handle.dispose().catch(() => undefined);
        }
      }
    } catch {
      // message.args() 在页面关闭/导航后可能抛错。
    }
  }

  private readonly onConsole = (message: PlaywrightConsoleMessage): void => {
    const location = message.location();
    const item: ConsoleMessage = {
      id: this.nextId++,
      type: consoleType(message.type()),
      text: message.text(),
      url: location.url || null,
      line: typeof location.lineNumber === 'number' ? location.lineNumber : null,
      column: typeof location.columnNumber === 'number' ? location.columnNumber : null,
      timestamp: Date.now(),
      stack: null,
      args: [],
    };
    this.push(item);
    this.emit(item);
    try {
      const handles = message.args();
      if (handles.length > 0) void this.enrichArgs(item, handles);
    } catch {
      // 无参数句柄时忽略。
    }
  };

  private readonly onPageError = (error: Error): void => {
    const item: ConsoleMessage = {
      id: this.nextId++,
      type: 'error',
      text: error.message,
      url: null,
      line: null,
      column: null,
      timestamp: Date.now(),
      stack: error.stack ?? null,
      args: [],
    };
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
    this.disposed = true;
    this.page.off('console', this.onConsole);
    this.page.off('pageerror', this.onPageError);
    this.page.off('framenavigated', this.onFrameNavigated);
    this.listeners.clear();
    this.clear();
  }
}