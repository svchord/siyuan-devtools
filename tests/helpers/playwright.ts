/** Playwright 边界测试共享的基础 fake：事件页、浏览器、Electron app 与端口信息常量（不含场景专有 stub）。 */
import { EventEmitter } from 'node:events';
import { vi } from 'vitest';
import type { Browser, BrowserContext, ElectronApplication, Page } from 'playwright-core';
import type { DevToolsActivePortInfo } from '../../src/electron/devtools.ts';

export const APP_URL = 'http://127.0.0.1:6806/stage/build/app/';

export const DEVTOOLS_PORT_INFO: DevToolsActivePortInfo = {
  port: 51501,
  browserPath: '/devtools/browser/test',
  url: 'http://127.0.0.1:51501',
};

/** 仅带 URL / isClosed 的轻量 Page（Electron 窗口发现或简单轮询用）。 */
export function fakeUrlPage(url: string = APP_URL): Page {
  return { isClosed: () => false, url: () => url } as unknown as Page;
}

/** EventEmitter Page + 固定主 frame：供 Console/Dialog/Network collector 事件测试复用。 */
export function fakeEventPage(): { page: Page; emitter: EventEmitter; frame: object } {
  const emitter = new EventEmitter();
  const frame = {};
  const page = Object.assign(emitter, {
    mainFrame: () => frame,
    locator: () => ({ count: async () => 0 }),
    context: () => ({ newCDPSession: vi.fn() }),
  });
  return { page: page as unknown as Page, emitter, frame };
}

export function fakeBrowser(pages: Page[] = []) {
  const emitter = new EventEmitter();
  let connected = true;
  const close = vi.fn(async (): Promise<void> => {
    connected = false;
    emitter.emit('disconnected');
  });
  const newContext = vi.fn(async (): Promise<BrowserContext> =>
    Object.assign(new EventEmitter(), { close: async () => {} }) as unknown as BrowserContext);
  const browser = Object.assign(emitter, {
    isConnected: () => connected,
    close,
    newContext,
    contexts: () => [{ pages: () => pages }],
  }) as unknown as Browser;
  return { browser, close, newContext, emitter };
}

export function fakeElectronApp(pages: Page[] = []) {
  const emitter = new EventEmitter();
  const processState = { exitCode: null as number | null, killed: false };
  const windows = vi.fn(() => pages);
  const close = vi.fn(async (): Promise<void> => {
    processState.exitCode = 0;
    emitter.emit('close');
  });
  const app = Object.assign(emitter, {
    windows,
    close,
    process: () => processState,
  }) as unknown as ElectronApplication;
  return { app, windows, close, processState, emitter };
}
