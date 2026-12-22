/** get_performance_metrics：页面 Performance API 摘要与 CDP 累计指标映射。 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import { McpPage } from '../src/McpPage.ts';
import { PerformanceInspector } from '../src/page/PerformanceInspector.ts';

const pageSnapshot = {
  now: 120.5,
  timeOrigin: 1_700_000_000_000,
  navigation: {
    type: 'navigate',
    redirectCount: 0,
    duration: 88.2,
    domInteractive: 40.1,
    domContentLoaded: 55.4,
    loadEventEnd: 88.2,
    responseStart: 10.2,
    responseEnd: 12.3,
  },
  paint: { firstPaint: 30.1, firstContentfulPaint: 32.4 },
  largestContentfulPaint: null,
  resources: {
    count: 1,
    totalTransferSize: 1024,
    totalDecodedBodySize: 2048,
    byInitiatorType: { link: { count: 1, transferSize: 1024 } },
    slowest: [{ name: 'https://example.test/fixture.css', initiatorType: 'link', duration: 3.2, transferSize: 1024 }],
  },
  memory: { usedJSHeapSize: 1000, totalJSHeapSize: 2000, jsHeapSizeLimit: 4000 },
};

function fakeSession() {
  const send = vi.fn(async (method: string) => {
    if (method === 'Performance.enable') return {};
    if (method === 'Performance.getMetrics') {
      return {
        metrics: [
          { name: 'TaskDuration', value: 0.25 },
          { name: 'ScriptDuration', value: 0.1 },
          { name: 'LayoutCount', value: 7 },
          { name: 'JSHeapUsedSize', value: 12345 },
        ],
      };
    }
    return {};
  });
  const detach = vi.fn(async () => undefined);
  return { session: { send, detach }, send, detach };
}

describe('PerformanceInspector', () => {
  it('转换 CDP 秒为毫秒并忽略缺失指标，dispose 释放 session', async () => {
    const { session, send, detach } = fakeSession();
    const context = { newCDPSession: vi.fn(async () => session) };
    const page = { context: () => context } as unknown as Page;
    const inspector = new PerformanceInspector(page);
    const first = await inspector.getMetrics();
    expect(first).toEqual({
      taskDurationMs: 250,
      scriptDurationMs: 100,
      layoutCount: 7,
      jsHeapUsedSize: 12345,
    });
    expect(send).toHaveBeenCalledWith('Performance.enable');
    expect(send).toHaveBeenCalledWith('Performance.getMetrics');
    await inspector.getMetrics();
    expect(context.newCDPSession).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.filter(([method]) => method === 'Performance.enable')).toHaveLength(1);
    await inspector.dispose();
    expect(detach).toHaveBeenCalledTimes(1);
  });
});

describe('McpPage.getPerformanceMetrics', () => {
  it('合并页面快照、CDP 指标与页面元信息', async () => {
    const { session } = fakeSession();
    const emitter = new EventEmitter();
    const page = Object.assign(emitter, {
      url: () => 'https://example.test/fixture',
      mainFrame: () => ({}),
      evaluate: vi.fn(async (fn: unknown) => {
        if (typeof fn === 'function' && fn.name === 'readPerformanceSnapshot') return pageSnapshot;
        return undefined;
      }),
      locator: () => ({ count: async () => 0 }),
      context: () => ({ newCDPSession: vi.fn(async () => session) }),
      on: EventEmitter.prototype.on.bind(emitter),
      off: EventEmitter.prototype.off.bind(emitter),
    });
    const mcpPage = new McpPage({
      id: 7,
      page: page as unknown as Page,
      context: { newCDPSession: vi.fn(async () => session) } as unknown as BrowserContext,
      contextKey: '__default__',
      target: 'browser',
      electronMode: null,
      frontend: 'desktop',
      viewport: { width: 1280, height: 720 },
      device: null,
      deviceProfile: null,
      theme: null,
      density: null,
      allowInsecure: false,
    });
    const result = await mcpPage.getPerformanceMetrics();
    expect(result).toMatchObject({
      ok: true,
      pageId: 7,
      url: 'https://example.test/fixture',
      now: 120.5,
      navigation: pageSnapshot.navigation,
      resources: { count: 1, totalTransferSize: 1024 },
      browserMetrics: { taskDurationMs: 250, layoutCount: 7 },
    });
    expect(typeof result.collectedAt).toBe('number');
    await mcpPage.dispose();
  });
});