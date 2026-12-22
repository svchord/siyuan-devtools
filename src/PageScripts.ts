/**
 * 兼容导出入口：浏览器端脚本已按领域拆分到 `src/page-scripts/*`。
 * 新代码建议直接从对应领域模块导入；既有调用方仍可从此处导入。
 */
export {
  applyDensity,
  applyTheme,
  readAppearance,
  ready,
  settle,
  waitForDomStable,
  takeSnapshot,
  readComputedProperties,
  readElementStyles,
  textPresent,
} from './page-scripts/index.ts';
export type {
  ComputedPropertiesPayload,
  Density,
  ElementStyleMeasurement,
  ElementStyleResult,
  Pseudo,
  SnapshotOptions,
  SnapshotResult,
  StylePayload,
  ThemeMode,
  WaitForPayload,
} from './page-scripts/index.ts';