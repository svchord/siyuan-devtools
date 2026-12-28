/** 页面事件收集的有界集合基类：超出 maxItems 丢弃最旧项；监听器释放由具体子类实现。 */
import type { Page } from 'playwright-core';

export abstract class PageCollector<T> {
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

  /** 返回浅数组快照：调用方修改返回数组不影响内部历史；元素对象仍共享，异步 enrich / outcome 更新可见。 */
  getData(): T[] {
    return this.items.slice();
  }

  abstract dispose(): void;
}
