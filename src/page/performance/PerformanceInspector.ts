/** 读取 Chromium CDP Performance 域累计指标（任务/脚本/布局耗时、节点与堆大小）。 */
import type { CDPSession, Page } from 'playwright-core';
import { readPerformanceSnapshot, type PerformanceSnapshot } from '../../page-scripts/index.ts';
import type { OperationOptions } from '../../types.ts';
import { describeError } from '../../utils/errors.ts';

interface CdpMetric {
  name: string;
  value: number;
}

const METRIC_FIELDS: Array<{ cdp: string; field: string; scale?: 'secondsToMs' }> = [
  { cdp: 'TaskDuration', field: 'taskDurationMs', scale: 'secondsToMs' },
  { cdp: 'ScriptDuration', field: 'scriptDurationMs', scale: 'secondsToMs' },
  { cdp: 'LayoutDuration', field: 'layoutDurationMs', scale: 'secondsToMs' },
  { cdp: 'RecalcStyleDuration', field: 'recalcStyleDurationMs', scale: 'secondsToMs' },
  { cdp: 'LayoutCount', field: 'layoutCount' },
  { cdp: 'RecalcStyleCount', field: 'recalcStyleCount' },
  { cdp: 'Nodes', field: 'nodes' },
  { cdp: 'JSEventListeners', field: 'jsEventListeners' },
  { cdp: 'Documents', field: 'documents' },
  { cdp: 'JSHeapUsedSize', field: 'jsHeapUsedSize' },
  { cdp: 'JSHeapTotalSize', field: 'jsHeapTotalSize' },
];

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export class PerformanceInspector {
  readonly #page: Page;
  #cdp: CDPSession | null = null;
  #enabled = false;

  constructor(page: Page) {
    this.#page = page;
  }

  private async ensureCdp(): Promise<CDPSession> {
    if (!this.#cdp) this.#cdp = await this.#page.context().newCDPSession(this.#page);
    const cdp = this.#cdp;
    if (!this.#enabled) {
      await cdp.send('Performance.enable');
      this.#enabled = true;
    }
    return cdp;
  }

  async getMetrics(): Promise<Record<string, number>> {
    const cdp = await this.ensureCdp();
    const result = (await cdp.send('Performance.getMetrics')) as unknown as { metrics?: CdpMetric[] };
    const values = new Map((result.metrics ?? []).map((metric) => [metric.name, metric.value]));
    const output: Record<string, number> = {};
    for (const item of METRIC_FIELDS) {
      const value = values.get(item.cdp);
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      output[item.field] = round(item.scale === 'secondsToMs' ? value * 1000 : value);
    }
    return output;
  }

  /** 组合页面内 Performance API 快照与 CDP 累计指标；CDP 失败时保留快照并附 browserMetricsError。 */
  async collectPageMetrics(options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const snapshot = (await this.#page.evaluate(readPerformanceSnapshot)) as PerformanceSnapshot;
    options.signal?.throwIfAborted();
    let browserMetrics: Record<string, number> | null = null;
    let browserMetricsError: string | undefined;
    try {
      browserMetrics = await this.getMetrics();
    } catch (cause) {
      browserMetricsError = describeError(cause);
    }
    options.signal?.throwIfAborted();
    let url = '';
    try {
      url = this.#page.url();
    } catch {
      // 页面关闭时返回空 url。
    }
    return {
      url,
      collectedAt: Date.now(),
      ...snapshot,
      browserMetrics,
      ...(browserMetricsError ? { browserMetricsError } : {}),
    };
  }

  async dispose(): Promise<void> {
    const cdp = this.#cdp;
    this.#cdp = null;
    this.#enabled = false;
    if (cdp) await cdp.detach().catch(() => undefined);
  }
}