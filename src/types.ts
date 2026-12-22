/**
 * 公共类型：工具参数类型一律从 zod schema 推导（单一真相），这里只做转出，
 * 并保留非参数的跨域结构（PageInfo / ConsoleMessage / ScreenshotResult 等）。
 */
import type { TargetKind } from './config/target.ts';
import type { Frontend } from './config/url.ts';
import type { Viewport } from './config/viewport.ts';
import type { Density, ThemeMode } from './PageScripts.ts';

export type { NewPageArgs, NavigateArgs, WaitForArgs } from './tools/pages.ts';
export type { ClickArgs, HoverArgs, FillArgs, PressKeyArgs, DragArgs } from './tools/input.ts';
export type { CssStylesArgs } from './tools/css.ts';
export type { EvaluateScriptArgs } from './tools/script.ts';
export type { ScreenshotArgs } from './tools/screenshot.ts';
export type { EmulateArgs } from './tools/emulation.ts';
export type { ConsoleArgs } from './tools/console.ts';
export type { SnapshotArgs } from './tools/snapshot.ts';

export interface Target {
  uid?: string | undefined;
  selector?: string | undefined;
}

export interface ConsoleMessage {
  type: 'log' | 'debug' | 'info' | 'error' | 'warning';
  text: string;
  url: string | null;
  line: number | null;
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
}

export interface PageInfo {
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
