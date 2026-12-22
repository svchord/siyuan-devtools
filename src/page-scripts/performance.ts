/**
 * 浏览器端函数：每个导出函数都会单独传给 page.evaluate()，
 * 函数体内不能引用模块作用域里的其他变量或 helper——所有辅助逻辑必须写在函数自己的内部。
 */

export interface PerformanceNavigationSummary {
  type: string;
  redirectCount: number;
  duration: number;
  domInteractive: number;
  domContentLoaded: number;
  loadEventEnd: number;
  responseStart: number;
  responseEnd: number;
}

export interface PerformancePaintSummary {
  firstPaint: number | null;
  firstContentfulPaint: number | null;
}

export interface PerformanceLargestContentfulPaint {
  startTime: number;
  size: number | null;
  element: string | null;
}

export interface PerformanceResourceEntry {
  name: string;
  initiatorType: string;
  duration: number;
  transferSize: number;
}

export interface PerformanceSnapshot {
  now: number;
  timeOrigin: number;
  navigation: PerformanceNavigationSummary | null;
  paint: PerformancePaintSummary;
  largestContentfulPaint: PerformanceLargestContentfulPaint | null;
  resources: {
    count: number;
    totalTransferSize: number;
    totalDecodedBodySize: number;
    byInitiatorType: Record<string, { count: number; transferSize: number }>;
    slowest: PerformanceResourceEntry[];
  };
  memory: {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
  } | null;
}

/** 读取当前文档的 Navigation/Paint/LCP/Resource/内存摘要；不触发重载或追踪录制。 */
export function readPerformanceSnapshot(): PerformanceSnapshot {
  const round = (value: number): number => Math.round(value * 100) / 100;

  const nav = (performance.getEntriesByType('navigation')[0] ?? null) as PerformanceNavigationTiming | null;
  const navigation: PerformanceNavigationSummary | null = nav
    ? {
        type: nav.type,
        redirectCount: nav.redirectCount,
        duration: round(nav.duration),
        domInteractive: round(nav.domInteractive),
        domContentLoaded: round(nav.domContentLoadedEventEnd),
        loadEventEnd: round(nav.loadEventEnd),
        responseStart: round(nav.responseStart),
        responseEnd: round(nav.responseEnd),
      }
    : null;

  const paints = performance.getEntriesByType('paint');
  const paintTime = (name: string): number | null => {
    const entry = paints.find((item) => item.name === name);
    return entry ? round(entry.startTime) : null;
  };
  const paint: PerformancePaintSummary = {
    firstPaint: paintTime('first-paint'),
    firstContentfulPaint: paintTime('first-contentful-paint'),
  };

  const lcpEntries = performance.getEntriesByType('largest-contentful-paint') as Array<
    PerformanceEntry & { size?: number; element?: Element | null }
  >;
  const lcp = lcpEntries[lcpEntries.length - 1];
  const largestContentfulPaint: PerformanceLargestContentfulPaint | null = lcp
    ? {
        startTime: round(lcp.startTime),
        size: typeof lcp.size === 'number' ? lcp.size : null,
        element: lcp.element ? lcp.element.tagName.toLowerCase() : null,
      }
    : null;

  const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
  const byInitiatorType: Record<string, { count: number; transferSize: number }> = {};
  let totalTransferSize = 0;
  let totalDecodedBodySize = 0;
  for (const resource of resources) {
    const initiator = resource.initiatorType || 'other';
    const transferSize = Number.isFinite(resource.transferSize) ? resource.transferSize : 0;
    totalTransferSize += transferSize;
    totalDecodedBodySize += Number.isFinite(resource.decodedBodySize) ? resource.decodedBodySize : 0;
    const bucket = byInitiatorType[initiator] ?? { count: 0, transferSize: 0 };
    bucket.count += 1;
    bucket.transferSize += transferSize;
    byInitiatorType[initiator] = bucket;
  }
  const slowest = resources
    .slice()
    .sort((left, right) => right.duration - left.duration)
    .slice(0, 5)
    .map((resource) => ({
      name: resource.name.length > 200 ? `${resource.name.slice(0, 200)}…` : resource.name,
      initiatorType: resource.initiatorType || 'other',
      duration: round(resource.duration),
      transferSize: Number.isFinite(resource.transferSize) ? resource.transferSize : 0,
    }));

  const performanceMemory = (
    performance as Performance & {
      memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number; jsHeapSizeLimit?: number };
    }
  ).memory;
  const memory = performanceMemory
    ? {
        usedJSHeapSize: performanceMemory.usedJSHeapSize ?? 0,
        totalJSHeapSize: performanceMemory.totalJSHeapSize ?? 0,
        jsHeapSizeLimit: performanceMemory.jsHeapSizeLimit ?? 0,
      }
    : null;

  return {
    now: round(performance.now()),
    timeOrigin: round(performance.timeOrigin),
    navigation,
    paint,
    largestContentfulPaint,
    resources: {
      count: resources.length,
      totalTransferSize,
      totalDecodedBodySize,
      byInitiatorType,
      slowest,
    },
    memory,
  };
}