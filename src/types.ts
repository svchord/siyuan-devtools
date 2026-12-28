/**
 * 公共类型：工具参数类型一律从 zod schema 推导（单一真相），这里只做转出，
 * 并保留非参数的跨域结构（PageInfo / ConsoleMessage / ScreenshotResult 等）。
 */
import type { TargetKind } from './config/target.ts';
import type { Frontend } from './config/url.ts';
import type { Viewport } from './config/viewport.ts';
import type { Density, ThemeMode } from './page-scripts/index.ts';

export type { NewPageArgs, NavigateArgs, WaitForArgs } from './tools/pages.ts';
export type { ClickArgs, HoverArgs, FillArgs, PressKeyArgs, DragArgs, TypeTextArgs, UploadFileArgs } from './tools/input.ts';
export type { CssStylesArgs } from './tools/css.ts';
export type { EvaluateScriptArgs } from './tools/script.ts';
export type { ScreenshotArgs } from './tools/screenshot.ts';
export type { EmulateArgs } from './tools/emulation.ts';
export type { ConsoleArgs, GetConsoleMessageArgs } from './tools/console.ts';
export type { ListDialogsArgs, HandleDialogArgs } from './tools/dialogs.ts';
export type {
  PerformanceMetricsArgs,
  PerformanceStartTraceArgs,
  PerformanceStopTraceArgs,
  PerformanceAnalyzeInsightArgs,
  PerformanceAnalyzeCustomTrackArgs,
} from './tools/performance.ts';
export type { ScreencastStartArgs, ScreencastStopArgs } from './tools/screencast.ts';
export type {
  GetVisibilityDiagnosticsArgs,
  RenderStartRecordingArgs,
  RenderStopRecordingArgs,
  GetRenderFrameArgs,
} from './tools/rendering.ts';
export type { ListAnimationsArgs, ControlAnimationsArgs } from './tools/animations.ts';
export type { NetworkRequestsArgs, GetNetworkRequestArgs } from './tools/network.ts';
export type { SnapshotArgs } from './tools/snapshot.ts';

export interface Target {
  uid?: string | undefined;
  selector?: string | undefined;
  /** 思源块 ID，对应 DOM 上的 data-node-id 属性。 */
  blockId?: string | undefined;
  /** 思源节点类型，对应 data-type（如 NodeParagraph / NodeHeading / NodeListItem）。 */
  dataType?: string | undefined;
  /** 思源节点子类型，对应 data-subtype（如 h2）。 */
  dataSubtype?: string | undefined;
}

export type DialogAction = 'accepted' | 'dismissed';

export interface DialogPolicy {
  accept: boolean;
  promptText?: string | undefined;
}

export interface DialogRecord {
  /** 页面生命周期内单调递增的稳定 ID。 */
  id: number;
  type: string;
  message: string;
  defaultPrompt: string | null;
  /** dialog 事件到达 Node 侧的 Unix 毫秒时间戳。 */
  timestamp: number;
  /** 触发时的处理动作；动作外未处理的弹窗为 pending，处理后可由 handle_dialog 更新。 */
  action: DialogAction | 'pending';
  /** 最终结果；pending 表示仍等待 handle_dialog，失败为 failed 并带 error。 */
  outcome: DialogAction | 'pending' | 'failed';
  error?: string;
}

export interface ConsoleMessage {
  /** 页面生命周期内单调递增的稳定 ID。 */
  id: number;
  type: 'log' | 'debug' | 'info' | 'error' | 'warning';
  text: string;
  url: string | null;
  line: number | null;
  column: number | null;
  /** 消息到达 Node 侧时的 Unix 毫秒时间戳。 */
  timestamp: number;
  /** pageerror 或 Error 参数的堆栈；拿不到时为 null。 */
  stack: string | null;
  /** 参数摘要（字符串/原始值/对象的截断字符串）。 */
  args: string[];
}

export interface NetworkRequestSummary {
  id: number;
  method: string;
  url: string;
  resourceType: string;
  status: number | null;
  statusText: string | null;
  /** HTTP 2xx 且没有网络失败。 */
  ok: boolean;
  /** 网络失败或 HTTP 4xx/5xx。 */
  failed: boolean;
  failure: string | null;
  mimeType: string | null;
  size: number | null;
  startedAt: string;
  durationMs: number | null;
  finished: boolean;
}

export interface NetworkResponseBody {
  size: number;
  mimeType: string | null;
  text?: string;
  preview?: string;
  truncated?: boolean;
  filePath?: string;
}

export interface NetworkRequestDetail extends NetworkRequestSummary {
  redirectedFromId: number | null;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  postData: string | null;
  body: NetworkResponseBody | null;
  bodyError?: string;
}

export type ElectronMode = 'launch' | 'attach';

/** 页面级操作的公共选项；signal 中止时，支持取消的等待会立即停止。 */
export interface OperationOptions {
  signal?: AbortSignal;
}

export interface EmulationOverrides {
  viewport: Viewport | null;
  theme: ThemeMode | null;
  density: Density | null;
  colorScheme: 'light' | 'dark' | 'no-preference' | null;
  reducedMotion: 'reduce' | 'no-preference' | null;
  /** CPU 节流倍率（>1 为生效覆盖；null 表示未覆盖或已重置为 1）。 */
  cpuThrottlingRate: number | null;
}

export interface PageInfo {
  pendingDialogId?: number;
  pageId: number;
  url: string;
  title: string;
  selected: boolean;
  target: TargetKind;
  electronMode: ElectronMode | null;
  frontend: Frontend;
  viewport: Viewport;
  device: string | null;
  /** 当前页面现读到的外观（observed）。 */
  theme: ThemeMode | null;
  density: Density | null;
  /** 调用方显式请求的整组 emulation override（requested）；null 表示未覆盖。 */
  overrides: EmulationOverrides;
  isolatedContext: string | null;
}

export interface ScreenshotResult {
  buffer: Buffer;
  mimeType: string;
  filePath: string | null;
  bytes: number;
}
