/** 浏览器原生 JS dialog 收集器：持久监听，统一按当前策略接受/取消并保留完整记录。 */
import type { Dialog, Page } from 'playwright-core';
import type { DialogPolicy, DialogRecord } from '../types.ts';
import { describeError } from '../utils/errors.ts';
import { PageCollector } from './PageCollector.ts';

export class DialogCollector extends PageCollector<DialogRecord> {
  readonly #listeners = new Set<(record: DialogRecord) => void>();
  readonly #pending = new Set<Promise<void>>();
  #policy: DialogPolicy = { accept: false };
  #nextId = 1;
  #disposed = false;

  private readonly onDialog = (dialog: Dialog): void => {
    if (this.#disposed) return;
    const policy = this.#policy;
    const type = dialog.type();
    let defaultPrompt: string | null = null;
    try {
      const value = dialog.defaultValue();
      defaultPrompt = value ? value : null;
    } catch {
      defaultPrompt = null;
    }
    const action = policy.accept ? 'accepted' : 'dismissed';
    const record: DialogRecord = {
      id: this.#nextId++,
      type,
      message: dialog.message(),
      defaultPrompt,
      timestamp: Date.now(),
      action,
      outcome: action,
    };
    this.push(record);
    for (const listener of this.#listeners) {
      try {
        listener(record);
      } catch {
        // 订阅者异常不影响 dialog 处理。
      }
    }

    let handling: Promise<void>;
    if (policy.accept) {
      const promptText = type === 'prompt' ? (policy.promptText ?? '') : undefined;
      handling = (promptText === undefined ? dialog.accept() : dialog.accept(promptText)).then(
        () => {
          record.outcome = 'accepted';
        },
        (cause: unknown) => {
          record.outcome = 'failed';
          record.error = describeError(cause);
        }
      );
    } else {
      handling = dialog.dismiss().then(
        () => {
          record.outcome = 'dismissed';
        },
        (cause: unknown) => {
          record.outcome = 'failed';
          record.error = describeError(cause);
        }
      );
    }
    this.#pending.add(handling);
    void handling.finally(() => {
      this.#pending.delete(handling);
    });
  };

  constructor(page: Page, options: { maxItems?: number } = {}) {
    super(page, { maxItems: options.maxItems ?? 100 });
    page.on('dialog', this.onDialog);
  }

  /** 设置当前 dialog 策略；返回恢复函数，动作结束后恢复原策略。 */
  setPolicy(policy: DialogPolicy): () => void {
    const previous = this.#policy;
    this.#policy = { ...policy };
    return () => {
      this.#policy = previous;
    };
  }

  /** 订阅新产生的 dialog 记录（动作反馈用）；返回取消订阅函数。 */
  subscribe(listener: (record: DialogRecord) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  getById(id: number): DialogRecord | undefined {
    return this.items.find((record) => record.id === id);
  }

  /** 等所有已触发的 accept/dismiss 落定，确保反馈里的 outcome 是最终结果。 */
  async flush(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.allSettled([...this.#pending]);
    }
  }

  override dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    try {
      this.page.off('dialog', this.onDialog);
    } catch {
      // 页面/浏览器已关闭时 off 可能失败，忽略。
    }
    this.#listeners.clear();
    this.#pending.clear();
  }
}