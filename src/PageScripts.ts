/**
 * 兼容导出入口：浏览器端脚本已按领域拆分到 `src/page-scripts/*`。
 * 新代码建议直接从对应领域模块导入；既有调用方仍可从此处导入。
 */
export {
  resolveDomPaths,
  applyDensity,
  applyTheme,
  readAppearance,
  ready,
  settle,
  waitForDomStable,
  takeSnapshot,
  readComputedProperties,
  readElementStyles,
  readPerformanceSnapshot,
  textPresent,
} from './page-scripts/index.ts';
export type {
  ComputedPropertiesPayload,
  Density,
  DomPathStep,
  ElementStyleMeasurement,
  ElementStyleResult,
  PerformanceLargestContentfulPaint,
  PerformanceNavigationSummary,
  PerformancePaintSummary,
  PerformanceResourceEntry,
  PerformanceSnapshot,
  Pseudo,
  ResolveDomPathsResult,
  SnapshotOptions,
  SnapshotResult,
  StylePayload,
  ThemeMode,
  WaitForPayload,
} from './page-scripts/index.ts';