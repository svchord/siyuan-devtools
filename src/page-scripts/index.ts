/** 按领域拆分的浏览器端脚本集合；项目内统一从本文件导入。 */
export type { Density, Pseudo, ThemeMode } from './types.ts';
export { applyDensity, applyTheme, readAppearance } from './appearance.ts';
export { createAnimationEngine } from './animations.ts';
export type {
  AnimationControlAction,
  AnimationControlResult,
  AnimationEngine,
  AnimationListResult,
  AnimationSummaryView,
} from './animations.ts';
export { readPerformanceSnapshot } from './performance.ts';
export type {
  PerformanceLargestContentfulPaint,
  PerformanceNavigationSummary,
  PerformancePaintSummary,
  PerformanceResourceEntry,
  PerformanceSnapshot,
} from './performance.ts';
export { ready, settle, waitForDomStable } from './readiness.ts';
export { createRenderEngine } from './rendering.ts';
export type {
  AncestorChainItem,
  BoxRect,
  ClippingAncestorInfo,
  OcclusionSummary,
  RenderEngine,
  RenderEngineSession,
  RenderFrameRecord,
  RenderIncludeKind,
  RenderInteractionMarker,
  RenderAnimationEvent,
  RenderAnimationLite,
  RenderPullChunk,
  RenderSessionConfig,
  RenderTargetSpecInput,
  TargetMeasurement,
  TargetSampleResult,
} from './rendering.ts';
export { takeSnapshot } from './snapshot.ts';
export type { SnapshotOptions, SnapshotResult } from './snapshot.ts';
export { readComputedProperties, readElementStyles } from './styles.ts';
export type {
  ComputedPropertiesPayload,
  ElementStyleMeasurement,
  ElementStyleResult,
  StylePayload,
} from './styles.ts';
