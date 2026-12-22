/** 页面注册表：维护 pageId → McpPage 映射与当前选中页。 */
import type { Page } from 'playwright-core';
import type { McpPage } from '../McpPage.ts';

export class PageRegistry {
  readonly #pages = new Map<number, McpPage>();
  #selectedId: number | null = null;

  register(page: McpPage): void {
    this.#pages.set(page.id, page);
    page.selected = this.#selectedId === page.id;
  }

  unregister(pageId: number): McpPage | undefined {
    const page = this.#pages.get(pageId);
    if (!page) return undefined;
    this.#pages.delete(pageId);
    page.selected = false;
    if (this.#selectedId === pageId) {
      const next = this.#pages.values().next().value as McpPage | undefined;
      this.#selectedId = next?.id ?? null;
      if (next) next.selected = true;
    }
    return page;
  }

  get(pageId: number): McpPage | undefined {
    return this.#pages.get(pageId);
  }

  has(pageId: number): boolean {
    return this.#pages.has(pageId);
  }

  getSelected(): McpPage | undefined {
    return this.#selectedId === null ? undefined : this.#pages.get(this.#selectedId);
  }

  get selectedId(): number | null {
    return this.#selectedId;
  }

  select(pageId: number): boolean {
    if (!this.#pages.has(pageId)) return false;
    for (const page of this.#pages.values()) page.selected = page.id === pageId;
    this.#selectedId = pageId;
    return true;
  }

  restoreSelection(pageId: number | null): void {
    const next = pageId !== null && this.#pages.has(pageId) ? pageId : (this.#pages.keys().next().value ?? null);
    this.#selectedId = next;
    for (const page of this.#pages.values()) page.selected = page.id === next;
  }

  list(): McpPage[] {
    return [...this.#pages.values()];
  }

  ids(): number[] {
    return [...this.#pages.keys()];
  }

  findByPlaywrightPage(page: Page): McpPage | undefined {
    for (const entry of this.#pages.values()) {
      if (entry.page === page) return entry;
    }
    return undefined;
  }

  detachAll(): McpPage[] {
    const pages = [...this.#pages.values()];
    this.#pages.clear();
    this.#selectedId = null;
    for (const page of pages) page.selected = false;
    return pages;
  }

  get size(): number {
    return this.#pages.size;
  }
}