/** 按领域拆分的浏览器端脚本集合；外部统一从 PageScripts.ts 或本文件导入。 */
export type { Density, Pseudo, ThemeMode } from './types.ts';
export { resolveDomPaths } from './accessibility.ts';
export type { DomPathStep, ResolveDomPathsResult } from './accessibility.ts';
export { applyDensity, applyTheme, readAppearance } from './appearance.ts';
export { readPerformanceSnapshot } from './performance.ts';
export type {
  PerformanceLargestContentfulPaint,
  PerformanceNavigationSummary,
  PerformancePaintSummary,
  PerformanceResourceEntry,
  PerformanceSnapshot,
} from './performance.ts';
export { ready, settle, waitForDomStable } from './readiness.ts';
export { takeSnapshot } from './snapshot.ts';
export type { SnapshotOptions, SnapshotResult } from './snapshot.ts';
export { readComputedProperties, readElementStyles } from './styles.ts';
export type {
  ComputedPropertiesPayload,
  ElementStyleMeasurement,
  ElementStyleResult,
  StylePayload,
} from './styles.ts';
export { textPresent } from './text.ts';
export type { WaitForPayload } from './text.ts';
