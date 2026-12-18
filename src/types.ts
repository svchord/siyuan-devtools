/** 公共类型：工具参数、页面信息与结果结构。 */
import type { TargetKind } from './config/target.ts';
import type { Frontend } from './config/url.ts';
import type { Viewport } from './config/viewport.ts';
import type { Density, Pseudo, ThemeMode } from './PageScripts.ts';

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
  theme: ThemeMode | null;
  density: Density | null;
  isolatedContext: string | null;
}

export interface NewPageArgs {
  target?: TargetKind | undefined;
  url?: string | undefined;
  frontend?: Frontend | undefined;
  viewport?: string | undefined;
  device?: string | undefined;
  theme?: ThemeMode | undefined;
  density?: Density | undefined;
  isolatedContext?: string | undefined;
  workspace?: string | undefined;
  timeout?: number | undefined;
}

export interface NavigateArgs {
  pageId: number;
  type?: 'url' | 'back' | 'forward' | 'reload' | undefined;
  url?: string | undefined;
  timeout?: number | undefined;
}

export interface ClickArgs {
  pageId: number;
  uid?: string | undefined;
  selector?: string | undefined;
  dblClick?: boolean | undefined;
  button?: 'left' | 'right' | 'middle' | undefined;
  timeout?: number | undefined;
  includeSnapshot?: boolean | undefined;
}

export interface HoverArgs {
  pageId: number;
  uid?: string | undefined;
  selector?: string | undefined;
  timeout?: number | undefined;
  includeSnapshot?: boolean | undefined;
}

export interface FillArgs {
  pageId: number;
  uid?: string | undefined;
  selector?: string | undefined;
  value: string;
  timeout?: number | undefined;
  includeSnapshot?: boolean | undefined;
}

export interface PressKeyArgs {
  pageId: number;
  key: string;
}

export interface DragArgs {
  pageId: number;
  from: Target;
  to: Target;
  timeout?: number | undefined;
}

export interface SnapshotArgs {
  pageId: number;
  selector?: string | undefined;
  verbose?: boolean | undefined;
  maxElements?: number | undefined;
}

export interface CssStylesArgs {
  pageId: number;
  uid?: string | undefined;
  selector?: string | undefined;
  computedProperties?: string[] | undefined;
  customProperties?: string[] | undefined;
  pseudo?: Pseudo | undefined;
}

export interface EvaluateScriptArgs {
  pageId: number;
  function: string;
  format?: 'function' | 'script' | undefined;
  args?: string[] | undefined;
  waitForStableDom?: boolean | undefined;
}

export interface ScreenshotArgs {
  pageId: number;
  uid?: string | undefined;
  selector?: string | undefined;
  fullPage?: boolean | undefined;
  format?: 'png' | 'jpeg' | undefined;
  quality?: number | undefined;
  filePath?: string | undefined;
  omitBackground?: boolean | undefined;
}

export interface EmulateArgs {
  pageId: number;
  viewport?: string | undefined;
  theme?: ThemeMode | undefined;
  density?: Density | undefined;
  colorScheme?: 'light' | 'dark' | 'no-preference' | undefined;
  reducedMotion?: 'reduce' | 'no-preference' | undefined;
}

export interface WaitForArgs {
  pageId: number;
  text: string[];
  visible?: boolean | undefined;
  timeout?: number | undefined;
}

export interface ConsoleArgs {
  pageId: number;
  types?: Array<'log' | 'debug' | 'info' | 'error' | 'warning'> | undefined;
  pageSize?: number | undefined;
  pageIdx?: number | undefined;
}

export interface ScreenshotResult {
  buffer: Buffer;
  mimeType: string;
  filePath: string | null;
  bytes: number;
}