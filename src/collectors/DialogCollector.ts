/**
 * CDP 原生 JS dialog 收集器：持久监听（适用于 Chromium / browser 目标的 CDP 弹窗）。
 * 动作执行期间按 PageActionRunner 设置的策略自动 accept/dismiss；
 * 动作之外（默认 manual）保持弹窗待处理，由 handle_dialog 显式决定。
 * 注意：Electron 桌面壳的 window.alert/confirm/prompt 走主进程同步原生窗口，不触发 CDP dialog 事件
 * 且弹窗期间阻塞调试端口，本收集器无法接管，需由用户在桌面关闭。
 */
import type { Dialog, Page } from 'playwright-core';
import type { DialogPolicy, DialogRecord } from '../types.ts';
import { UserError, describeError } from '../utils/errors.ts';
import { PageCollector } from './PageCollector.ts';

interface PendingDialog {
  dialog: Dialog;
  record: DialogRecord;
}

export class DialogCollector extends PageCollector<DialogRecord> {
  readonly #listeners = new Set<(record: DialogRecord) => void>();
  readonly #pendingDialogs = new Map<number, PendingDialog>();
  readonly #handling = new Set<Promise<void>>();
  #policy: DialogPolicy | null = null;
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
    const action: DialogRecord['action'] = policy === null ? 'pending' : policy.accept ? 'accepted' : 'dismissed';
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

    if (policy === null) {
      this.#pendingDialogs.set(record.id, { dialog, record });
      return;
    }
    const promptText = policy.accept && type === 'prompt' ? (policy.promptText ?? '') : undefined;
    this.trackHandling(this.perform(record, dialog, policy.accept, promptText));
  };

  constructor(page: Page, options: { maxItems?: number } = {}) {
    super(page, { maxItems: options.maxItems ?? 100 });
    page.on('dialog', this.onDialog);
  }

  private async perform(
    record: DialogRecord,
    dialog: Dialog,
    accept: boolean,
    promptText?: string
  ): Promise<void> {
    try {
      if (accept) {
        await (record.type === 'prompt' ? dialog.accept(promptText ?? '') : dialog.accept());
      } else {
        await dialog.dismiss();
      }
      record.action = accept ? 'accepted' : 'dismissed';
      record.outcome = record.action;
    } catch (cause: unknown) {
      record.outcome = 'failed';
      record.error = describeError(cause);
    }
  }

  private trackHandling(promise: Promise<void>): Promise<void> {
    this.#handling.add(promise);
    void promise.finally(() => this.#handling.delete(promise));
    return promise;
  }

  /** 设置自动处理策略；传 null 恢复为 manual（动作外保持 pending）。返回恢复原策略的函数。 */
  setPolicy(policy: DialogPolicy | null): () => void {
    const previous = this.#policy;
    this.#policy = policy ? { ...policy } : null;
    return () => {
      this.#policy = previous;
    };
  }

  hasPending(): boolean {
    return this.#pendingDialogs.size > 0;
  }

  firstPendingId(): number | null {
    const first = this.#pendingDialogs.keys().next();
    return first.done ? null : first.value;
  }

  /** 显式处理一个待处理弹窗（id 省略时处理最近一个）。 */
  async handle(
    id: number | undefined,
    action: 'accept' | 'dismiss',
    promptText?: string
  ): Promise<DialogRecord> {
    let selectedId: number | undefined = id;
    if (selectedId === undefined) {
      for (const key of this.#pendingDialogs.keys()) selectedId = key;
    }
    const entry = selectedId === undefined ? undefined : this.#pendingDialogs.get(selectedId);
    if (!entry || selectedId === undefined) {
      throw new UserError(
        id !== undefined
          ? `未找到待处理弹窗 id=${id}（可能已被处理）；用 list_dialogs 查看当前记录`
          : '当前没有待处理的原生弹窗；先触发弹窗或查看 list_dialogs',
        'DIALOG_NOT_FOUND'
      );
    }
    this.#pendingDialogs.delete(selectedId);
    const promise = this.perform(entry.record, entry.dialog, action === 'accept', promptText);
    await this.trackHandling(promise);
    if (entry.record.outcome === 'failed') {
      throw new UserError(`处理弹窗 id=${selectedId} 失败：${entry.record.error ?? '未知错误'}`, 'PAGE_ACTION_FAILED');
    }
    return { ...entry.record };
  }

  /** 关闭/解除跟踪前清理仍未处理的弹窗，防止原生模态框卡住关闭或留在用户桌面上。 */
  async dismissAllPending(): Promise<void> {
    if (this.#pendingDialogs.size === 0) return;
    const entries = [...this.#pendingDialogs.values()];
    this.#pendingDialogs.clear();
    await Promise.all(entries.map((entry) => this.trackHandling(this.perform(entry.record, entry.dialog, false))));
  }

  subscribe(listener: (record: DialogRecord) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** 等所有已触发的自动/手动处理落定。 */
  async flush(): Promise<void> {
    while (this.#handling.size > 0) {
      await Promise.allSettled([...this.#handling]);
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
    for (const entry of this.#pendingDialogs.values()) {
      void entry.dialog.dismiss().catch(() => undefined);
    }
    this.#pendingDialogs.clear();
    this.#listeners.clear();
    this.#handling.clear();
  }
}
