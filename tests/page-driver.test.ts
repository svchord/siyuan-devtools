/** PageDriver：target 差异逻辑（Chrome CDP 设备模拟 / Electron launch 窗口与 attach CDP），全部用手写 fake，不启动真实浏览器。 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CDPSession, ElectronApplication, ElementHandle, Locator, Page } from 'playwright-core';
import type { DeviceProfile } from '../src/config/device.ts';
import type { CreatePageDriverOptions } from '../src/drivers/PageDriver.ts';
import { ChromePageDriver, ElectronPageDriver, createPageDriver } from '../src/drivers/PageDriver.ts';
import { UserError } from '../src/utils/errors.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

type CdpHandler = (params: unknown) => unknown;

function fakeCdpSession(handlers: Record<string, CdpHandler> = {}) {
  const send = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
    const handler = handlers[method];
    if (!handler) return {};
    return await handler(params);
  });
  const detach = vi.fn(async (): Promise<void> => undefined);
  const session = { send, detach } as unknown as CDPSession;
  return { session, send, detach };
}

type FakeCdp = ReturnType<typeof fakeCdpSession>;

interface FakePageOptions {
  url?: string;
  title?: string;
  sessions?: FakeCdp[];
}

function fakePage(options: FakePageOptions = {}) {
  const queuedSessions = [...(options.sessions ?? [])];
  const newCDPSession = vi.fn(async (_page: Page): Promise<CDPSession> => {
    const cdp = queuedSessions.shift() ?? fakeCdpSession();
    return cdp.session;
  });
  const context = { newCDPSession };
  const url = vi.fn((): string => options.url ?? 'http://127.0.0.1:6806/');
  const title = vi.fn(async (): Promise<string> => options.title ?? 'SiYuan');
  const evaluate = vi.fn(async (fn: (...args: unknown[]) => unknown, ...args: unknown[]): Promise<unknown> => {
    return await fn(...args);
  });
  const setViewportSize = vi.fn(async (_viewport: { width: number; height: number }): Promise<void> => undefined);
  const shot = Buffer.from('page-shot');
  const screenshot = vi.fn(async (_options?: Record<string, unknown>): Promise<Buffer> => shot);
  const bringToFront = vi.fn(async (): Promise<void> => undefined);
  const page = {
    context: () => context,
    url,
    title,
    evaluate,
    setViewportSize,
    screenshot,
    bringToFront,
  } as unknown as Page;
  return { page, context, newCDPSession, url, title, evaluate, setViewportSize, screenshot, bringToFront, shot };
}

const DEFAULT_VIEWPORT = { width: 1024, height: 768 };

function createOptions(page: Page, overrides: Partial<CreatePageDriverOptions> = {}): CreatePageDriverOptions {
  return {
    page,
    target: 'browser',
    electronMode: null,
    viewport: { ...DEFAULT_VIEWPORT },
    deviceProfile: null,
    ...overrides,
  };
}

interface FakeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function fakeDomElement(rect: FakeRect) {
  return {
    getBoundingClientRect: () => ({
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      top: rect.y,
      left: rect.x,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
      toJSON: () => rect,
    }),
  };
}

function fakeElementHandle(rect: FakeRect) {
  const shot = Buffer.from('handle-shot');
  const element = fakeDomElement(rect);
  const scrollIntoViewIfNeeded = vi.fn(async (): Promise<void> => undefined);
  const evaluate = vi.fn(async (fn: (el: ReturnType<typeof fakeDomElement>) => unknown): Promise<unknown> => await fn(element));
  const screenshot = vi.fn(async (_options?: Record<string, unknown>): Promise<Buffer> => shot);
  const handle = { scrollIntoViewIfNeeded, evaluate, screenshot } as unknown as ElementHandle;
  return { handle, scrollIntoViewIfNeeded, evaluate, screenshot, shot };
}

function fakeLocator(rect: FakeRect) {
  const shot = Buffer.from('locator-shot');
  const element = fakeDomElement(rect);
  const scrollIntoViewIfNeeded = vi.fn(async (): Promise<void> => undefined);
  const evaluate = vi.fn(async (fn: (el: ReturnType<typeof fakeDomElement>) => unknown): Promise<unknown> => await fn(element));
  const screenshot = vi.fn(async (_options?: Record<string, unknown>): Promise<Buffer> => shot);
  const locator = { scrollIntoViewIfNeeded, evaluate, screenshot } as unknown as Locator;
  return { locator, scrollIntoViewIfNeeded, evaluate, screenshot, shot };
}

function fakeBrowserWindow(options: { url: string; maximized?: boolean }) {
  const webContents = { getURL: (): string => options.url };
  const isMaximized = vi.fn((): boolean => options.maximized === true);
  const unmaximize = vi.fn((): void => undefined);
  const setContentSize = vi.fn((_width: number, _height: number): void => undefined);
  const show = vi.fn((): void => undefined);
  const focus = vi.fn((): void => undefined);
  return { webContents, isMaximized, unmaximize, setContentSize, show, focus };
}

type FakeBrowserWindow = ReturnType<typeof fakeBrowserWindow>;

function fakeElectronApp(windows: Map<Page, FakeBrowserWindow>) {
  const handles = new Map<
    Page,
    { evaluate: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }
  >();
  const browserWindow = vi.fn(async (page: Page) => {
    const target = windows.get(page);
    if (!target) throw new Error('window not found for page');
    const evaluate = vi.fn(
      async (fn: (window: FakeBrowserWindow, arg?: unknown) => unknown, arg?: unknown): Promise<unknown> =>
        await fn(target, arg)
    );
    const dispose = vi.fn(async (): Promise<void> => undefined);
    handles.set(page, { evaluate, dispose });
    return { evaluate, dispose };
  });
  const app = { browserWindow } as unknown as ElectronApplication;
  return { app, browserWindow, handles };
}

const CHROME_SHOT_BYTES = Buffer.from('chrome-shot');

function chromeCdp(handlers: Record<string, CdpHandler> = {}) {
  return fakeCdpSession({
    'Page.captureScreenshot': () => ({ data: CHROME_SHOT_BYTES.toString('base64') }),
    ...handlers,
  });
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

const MOBILE_PROFILE: DeviceProfile = {
  screenWidth: 390,
  screenHeight: 844,
  deviceScaleFactor: 3,
  mobile: true,
  hasTouch: true,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
};

describe('createPageDriver', () => {
  it("target 'browser' 返回 ChromePageDriver（kind 为 browser）", () => {
    const page = fakePage();
    const driver = createPageDriver(createOptions(page.page, { target: 'browser' }));
    expect(driver).toBeInstanceOf(ChromePageDriver);
    expect(driver.kind).toBe('browser');
  });

  it("target 'electron' 返回 ElectronPageDriver（kind 为 electron）", () => {
    const page = fakePage();
    const driver = createPageDriver(createOptions(page.page, { target: 'electron', electronMode: 'attach' }));
    expect(driver).toBeInstanceOf(ElectronPageDriver);
    expect(driver.kind).toBe('electron');
  });
});

describe('ElectronPageDriver', () => {
  describe('initialize', () => {
    it('创建 CDP 会话并发送 Emulation.setFocusEmulationEnabled，重复调用不重建会话', async () => {
      const cdp = fakeCdpSession();
      const page = fakePage({ sessions: [cdp] });
      const driver = new ElectronPageDriver(createOptions(page.page, { target: 'electron', electronMode: 'launch' }));

      await driver.initialize();

      expect(page.newCDPSession).toHaveBeenCalledTimes(1);
      expect(page.newCDPSession).toHaveBeenCalledWith(page.page);
      expect(cdp.send).toHaveBeenCalledTimes(1);
      expect(cdp.send).toHaveBeenCalledWith('Emulation.setFocusEmulationEnabled', { enabled: true });

      await driver.initialize();
      expect(page.newCDPSession).toHaveBeenCalledTimes(1);
      expect(cdp.send).toHaveBeenCalledTimes(1);
    });

    it('newCDPSession 失败时吞掉错误且不保留坏会话，后续可重试', async () => {
      const cdp = fakeCdpSession();
      const page = fakePage({ sessions: [cdp] });
      page.newCDPSession.mockRejectedValueOnce(new Error('CDP unavailable'));
      const driver = new ElectronPageDriver(createOptions(page.page, { target: 'electron', electronMode: 'launch' }));

      await expect(driver.initialize()).resolves.toBeUndefined();
      expect(page.newCDPSession).toHaveBeenCalledTimes(1);

      await expect(driver.dispose()).resolves.toBeUndefined();
      expect(cdp.detach).not.toHaveBeenCalled();

      await driver.initialize();
      expect(page.newCDPSession).toHaveBeenCalledTimes(2);
      expect(cdp.send).toHaveBeenCalledWith('Emulation.setFocusEmulationEnabled', { enabled: true });
    });

    it('focus emulation 发送失败时吞掉错误、销毁会话并允许重试', async () => {
      const failed = fakeCdpSession();
      failed.send.mockRejectedValueOnce(new Error('focus emulation unsupported'));
      const retried = fakeCdpSession();
      const page = fakePage({ sessions: [failed, retried] });
      const driver = new ElectronPageDriver(createOptions(page.page, { target: 'electron', electronMode: 'launch' }));

      await expect(driver.initialize()).resolves.toBeUndefined();
      expect(failed.send).toHaveBeenCalledWith('Emulation.setFocusEmulationEnabled', { enabled: true });
      expect(failed.detach).toHaveBeenCalledTimes(1);

      await driver.initialize();
      expect(page.newCDPSession).toHaveBeenCalledTimes(2);
      expect(retried.send).toHaveBeenCalledWith('Emulation.setFocusEmulationEnabled', { enabled: true });

      await driver.dispose();
      expect(failed.detach).toHaveBeenCalledTimes(1);
      expect(retried.detach).toHaveBeenCalledTimes(1);
    });
  });

  describe('applyViewport', () => {
    it('launch 模式按 page 精确映射窗口，同 URL 的其它窗口不受影响', async () => {
      const pageUrl = 'http://127.0.0.1:6806/';
      const page = fakePage({ url: pageUrl });
      const otherPage = fakePage({ url: pageUrl });
      const targetWindow = fakeBrowserWindow({ url: pageUrl, maximized: true });
      const otherWindow = fakeBrowserWindow({ url: pageUrl, maximized: true });
      const app = fakeElectronApp(
        new Map([
          [otherPage.page, otherWindow],
          [page.page, targetWindow],
        ])
      );
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'launch', electronApp: app.app })
      );

      await driver.applyViewport({ width: 1280, height: 800 });

      expect(app.browserWindow).toHaveBeenCalledTimes(1);
      expect(app.browserWindow).toHaveBeenCalledWith(page.page);
      expect(targetWindow.unmaximize).toHaveBeenCalledTimes(1);
      expect(targetWindow.setContentSize).toHaveBeenCalledTimes(1);
      expect(targetWindow.setContentSize).toHaveBeenCalledWith(1280, 800);
      const unmaximizeOrder = targetWindow.unmaximize.mock.invocationCallOrder[0] ?? 0;
      const resizeOrder = targetWindow.setContentSize.mock.invocationCallOrder[0] ?? 0;
      expect(unmaximizeOrder).toBeGreaterThan(0);
      expect(unmaximizeOrder).toBeLessThan(resizeOrder);
      expect(otherWindow.unmaximize).not.toHaveBeenCalled();
      expect(otherWindow.setContentSize).not.toHaveBeenCalled();
      expect(page.setViewportSize).not.toHaveBeenCalled();
      expect(app.handles.get(page.page)?.dispose).toHaveBeenCalledTimes(1);
    });

    it('launch 模式窗口未最大化时直接 setContentSize', async () => {
      const pageUrl = 'http://127.0.0.1:6806/';
      const page = fakePage({ url: pageUrl });
      const targetWindow = fakeBrowserWindow({ url: pageUrl, maximized: false });
      const app = fakeElectronApp(new Map([[page.page, targetWindow]]));
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'launch', electronApp: app.app })
      );

      await driver.applyViewport({ width: 900, height: 700 });

      expect(targetWindow.isMaximized).toHaveBeenCalledTimes(1);
      expect(targetWindow.unmaximize).not.toHaveBeenCalled();
      expect(targetWindow.setContentSize).toHaveBeenCalledWith(900, 700);
    });

    it('launch 模式 browserWindow 抛错时回退 page.setViewportSize', async () => {
      const page = fakePage();
      const app = fakeElectronApp(new Map());
      app.browserWindow.mockRejectedValueOnce(new Error('window closed'));
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'launch', electronApp: app.app })
      );

      await driver.applyViewport({ width: 1024, height: 720 });

      expect(app.browserWindow).toHaveBeenCalledTimes(1);
      expect(app.browserWindow).toHaveBeenCalledWith(page.page);
      expect(page.setViewportSize).toHaveBeenCalledTimes(1);
      expect(page.setViewportSize).toHaveBeenCalledWith({ width: 1024, height: 720 });
    });

    it('launch 模式缺少 electronApp 时回退 page.setViewportSize', async () => {
      const page = fakePage();
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'launch' })
      );

      await driver.applyViewport({ width: 800, height: 600 });

      expect(page.setViewportSize).toHaveBeenCalledWith({ width: 800, height: 600 });
    });

    it('attach 模式读取 window.devicePixelRatio 并发送 CDP 设备指标，复用会话与 DPR', async () => {
      vi.stubGlobal('window', { devicePixelRatio: 2 });
      const cdp = fakeCdpSession();
      const page = fakePage({ sessions: [cdp] });
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'attach' })
      );

      await driver.applyViewport({ width: 900, height: 700 });

      expect(page.evaluate).toHaveBeenCalledTimes(1);
      expect(page.newCDPSession).toHaveBeenCalledTimes(1);
      expect(page.newCDPSession).toHaveBeenCalledWith(page.page);
      expect(cdp.send).toHaveBeenCalledTimes(2);
      expect(cdp.send).toHaveBeenNthCalledWith(1, 'Emulation.setDeviceMetricsOverride', {
        width: 900,
        height: 700,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 900,
        screenHeight: 700,
        screenOrientation: { type: 'landscapePrimary', angle: 90 },
      });
      expect(cdp.send).toHaveBeenNthCalledWith(2, 'Emulation.setTouchEmulationEnabled', { enabled: false });
      expect(page.setViewportSize).not.toHaveBeenCalled();

      await driver.applyViewport({ width: 1000, height: 650 });

      expect(page.evaluate).toHaveBeenCalledTimes(1);
      expect(page.newCDPSession).toHaveBeenCalledTimes(1);
      expect(cdp.send).toHaveBeenCalledTimes(4);
      expect(cdp.send).toHaveBeenNthCalledWith(3, 'Emulation.setDeviceMetricsOverride', {
        width: 1000,
        height: 650,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 1000,
        screenHeight: 650,
        screenOrientation: { type: 'landscapePrimary', angle: 90 },
      });
    });

    it('attach 模式非法 DPR 回退为 1', async () => {
      vi.stubGlobal('window', { devicePixelRatio: Number.NaN });
      const cdp = fakeCdpSession();
      const page = fakePage({ sessions: [cdp] });
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'attach' })
      );

      await driver.applyViewport({ width: 900, height: 700 });

      expect(cdp.send).toHaveBeenNthCalledWith(
        1,
        'Emulation.setDeviceMetricsOverride',
        expect.objectContaining({ deviceScaleFactor: 1 })
      );
    });

    it('attach 模式 CDP send 失败时回退 page.setViewportSize', async () => {
      vi.stubGlobal('window', { devicePixelRatio: 1.5 });
      const cdp = fakeCdpSession();
      cdp.send.mockRejectedValueOnce(new Error('cdp send failed'));
      const page = fakePage({ sessions: [cdp] });
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'attach' })
      );

      await expect(driver.applyViewport({ width: 900, height: 700 })).resolves.toBeUndefined();

      expect(page.setViewportSize).toHaveBeenCalledTimes(1);
      expect(page.setViewportSize).toHaveBeenCalledWith({ width: 900, height: 700 });
    });

    it('attach 模式创建 CDP 会话失败时回退 page.setViewportSize', async () => {
      vi.stubGlobal('window', { devicePixelRatio: 2 });
      const page = fakePage();
      page.newCDPSession.mockRejectedValueOnce(new Error('no cdp'));
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'attach' })
      );

      await expect(driver.applyViewport({ width: 900, height: 700 })).resolves.toBeUndefined();

      expect(page.setViewportSize).toHaveBeenCalledTimes(1);
      expect(page.setViewportSize).toHaveBeenCalledWith({ width: 900, height: 700 });
    });
  });

  describe('screenshot', () => {
    it('无目标时走 page.screenshot：png 不带 quality，fullPage / omitBackground 透传', async () => {
      const page = fakePage();
      const driver = new ElectronPageDriver(createOptions(page.page, { target: 'electron', electronMode: 'launch' }));

      const buffer = await driver.screenshot(null, {
        format: 'png',
        fullPage: true,
        omitBackground: true,
        quality: 80,
      });

      expect(buffer).toBe(page.shot);
      expect(page.screenshot).toHaveBeenCalledTimes(1);
      expect(page.screenshot).toHaveBeenCalledWith({
        type: 'png',
        omitBackground: true,
        fullPage: true,
      });
    });

    it('无目标时 jpeg 才携带 quality，未指定时默认 fullPage=false、omitBackground=false', async () => {
      const page = fakePage();
      const driver = new ElectronPageDriver(createOptions(page.page, { target: 'electron', electronMode: 'launch' }));

      await driver.screenshot(null, { format: 'jpeg', quality: 82 });

      expect(page.screenshot).toHaveBeenNthCalledWith(1, {
        type: 'jpeg',
        omitBackground: false,
        fullPage: false,
        quality: 82,
      });

      page.screenshot.mockClear();
      await driver.screenshot(null, { format: 'jpeg' });

      expect(page.screenshot).toHaveBeenCalledWith({
        type: 'jpeg',
        omitBackground: false,
        fullPage: false,
      });
    });

    it('snapshot 目标调用 handle.screenshot 且不走 page.screenshot', async () => {
      const page = fakePage();
      const handle = fakeElementHandle({ x: 1, y: 2, width: 30, height: 40 });
      const driver = new ElectronPageDriver(createOptions(page.page, { target: 'electron', electronMode: 'launch' }));

      const buffer = await driver.screenshot(
        { kind: 'snapshot', handle: handle.handle },
        { format: 'png', omitBackground: true, quality: 60 }
      );

      expect(buffer).toBe(handle.shot);
      expect(handle.screenshot).toHaveBeenCalledTimes(1);
      expect(handle.screenshot).toHaveBeenCalledWith({ type: 'png', omitBackground: true });
      expect(page.screenshot).not.toHaveBeenCalled();
    });

    it('selector 目标调用 locator.screenshot 并保留 jpeg quality', async () => {
      const page = fakePage();
      const locator = fakeLocator({ x: 1, y: 2, width: 30, height: 40 });
      const driver = new ElectronPageDriver(createOptions(page.page, { target: 'electron', electronMode: 'launch' }));

      const buffer = await driver.screenshot(
        { kind: 'selector', locator: locator.locator },
        { format: 'jpeg', quality: 75 }
      );

      expect(buffer).toBe(locator.shot);
      expect(locator.screenshot).toHaveBeenCalledTimes(1);
      expect(locator.screenshot).toHaveBeenCalledWith({ type: 'jpeg', omitBackground: false, quality: 75 });
      expect(page.screenshot).not.toHaveBeenCalled();
    });
  });

  describe('bringToFront', () => {
    it('launch 模式按 page 精确映射窗口并依次 show + focus', async () => {
      const pageUrl = 'http://127.0.0.1:6806/';
      const page = fakePage({ url: pageUrl });
      const otherPage = fakePage({ url: pageUrl });
      const targetWindow = fakeBrowserWindow({ url: pageUrl });
      const otherWindow = fakeBrowserWindow({ url: pageUrl });
      const app = fakeElectronApp(
        new Map([
          [otherPage.page, otherWindow],
          [page.page, targetWindow],
        ])
      );
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'launch', electronApp: app.app })
      );

      await driver.bringToFront();

      expect(app.browserWindow).toHaveBeenCalledTimes(1);
      expect(app.browserWindow).toHaveBeenCalledWith(page.page);
      expect(targetWindow.show).toHaveBeenCalledTimes(1);
      expect(targetWindow.focus).toHaveBeenCalledTimes(1);
      const showOrder = targetWindow.show.mock.invocationCallOrder[0] ?? 0;
      const focusOrder = targetWindow.focus.mock.invocationCallOrder[0] ?? 0;
      expect(showOrder).toBeGreaterThan(0);
      expect(showOrder).toBeLessThan(focusOrder);
      expect(otherWindow.show).not.toHaveBeenCalled();
      expect(otherWindow.focus).not.toHaveBeenCalled();
      expect(page.bringToFront).not.toHaveBeenCalled();
      expect(app.handles.get(page.page)?.dispose).toHaveBeenCalledTimes(1);
    });

    it('launch 模式 browserWindow 抛错时回退 page.bringToFront', async () => {
      const page = fakePage();
      const app = fakeElectronApp(new Map());
      app.browserWindow.mockRejectedValueOnce(new Error('app gone'));
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'launch', electronApp: app.app })
      );

      await driver.bringToFront();

      expect(app.browserWindow).toHaveBeenCalledTimes(1);
      expect(page.bringToFront).toHaveBeenCalledTimes(1);
    });

    it('attach 模式按页面标题激活系统窗口，同时保留页面级聚焦', async () => {
      const page = fakePage({ title: '基期量与现期量 - siyuan - 思源笔记 v3.9.0' });
      const app = fakeElectronApp(new Map([[page.page, fakeBrowserWindow({ url: page.url() })]]));
      const activateWindow = vi.fn(async () => true);
      const driver = new ElectronPageDriver(
        createOptions(page.page, {
          target: 'electron',
          electronMode: 'attach',
          electronApp: app.app,
          activateWindow,
        })
      );

      await driver.bringToFront();

      expect(app.browserWindow).not.toHaveBeenCalled();
      expect(activateWindow).toHaveBeenCalledTimes(1);
      expect(activateWindow).toHaveBeenCalledWith('基期量与现期量 - siyuan - 思源笔记 v3.9.0');
      expect(page.bringToFront).toHaveBeenCalledTimes(1);
    });

    it('attach 模式系统窗口激活失败时不抛错，仍保留页面级聚焦', async () => {
      const page = fakePage({ title: 'SiYuan' });
      const activateWindow = vi.fn(async () => {
        throw new Error('window not found');
      });
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'attach', activateWindow })
      );

      await expect(driver.bringToFront()).resolves.toBeUndefined();

      expect(activateWindow).toHaveBeenCalledTimes(1);
      expect(page.bringToFront).toHaveBeenCalledTimes(1);
    });

    it('launch 模式缺少 electronApp 时回退 page.bringToFront', async () => {
      const page = fakePage();
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'launch' })
      );

      await driver.bringToFront();

      expect(page.bringToFront).toHaveBeenCalledTimes(1);
    });
  });

  describe('dispose', () => {
    it('detach 已创建的 focus 与 attach CDP 会话，重复调用不重复 detach', async () => {
      vi.stubGlobal('window', { devicePixelRatio: 1 });
      const focus = fakeCdpSession();
      const attach = fakeCdpSession();
      const page = fakePage({ sessions: [focus, attach] });
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'attach' })
      );

      await driver.initialize();
      await driver.applyViewport({ width: 800, height: 600 });
      expect(page.newCDPSession).toHaveBeenCalledTimes(2);
      expect(focus.detach).not.toHaveBeenCalled();
      expect(attach.detach).not.toHaveBeenCalled();

      await driver.dispose();
      expect(focus.detach).toHaveBeenCalledTimes(1);
      expect(attach.detach).toHaveBeenCalledTimes(1);

      await driver.dispose();
      expect(focus.detach).toHaveBeenCalledTimes(1);
      expect(attach.detach).toHaveBeenCalledTimes(1);
    });

    it('未创建任何 CDP 会话时 dispose 不报错', async () => {
      const page = fakePage();
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'launch' })
      );

      await expect(driver.dispose()).resolves.toBeUndefined();
      expect(page.newCDPSession).not.toHaveBeenCalled();
    });

    it('detach 失败被吞掉', async () => {
      const focus = fakeCdpSession();
      focus.detach.mockRejectedValueOnce(new Error('already detached'));
      const page = fakePage({ sessions: [focus] });
      const driver = new ElectronPageDriver(
        createOptions(page.page, { target: 'electron', electronMode: 'launch' })
      );
      await driver.initialize();

      await expect(driver.dispose()).resolves.toBeUndefined();
      expect(focus.detach).toHaveBeenCalledTimes(1);
    });
  });
});

describe('ChromePageDriver', () => {
  describe('initialize / applyViewport', () => {
    it('有 deviceProfile 时发送设备指标、触摸与 UA 覆盖', async () => {
      const cdp = chromeCdp();
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(
        createOptions(page.page, {
          target: 'browser',
          viewport: { width: 402, height: 874 },
          deviceProfile: MOBILE_PROFILE,
        })
      );

      await driver.initialize();

      expect(page.newCDPSession).toHaveBeenCalledTimes(1);
      expect(page.newCDPSession).toHaveBeenCalledWith(page.page);
      expect(cdp.send.mock.calls.map(([method]) => method)).toEqual([
        'Emulation.setFocusEmulationEnabled',
        'Emulation.setDeviceMetricsOverride',
        'Emulation.setTouchEmulationEnabled',
        'Emulation.setUserAgentOverride',
      ]);
      expect(cdp.send).toHaveBeenNthCalledWith(1, 'Emulation.setFocusEmulationEnabled', { enabled: true });
      expect(cdp.send).toHaveBeenNthCalledWith(2, 'Emulation.setDeviceMetricsOverride', {
        width: 402,
        height: 874,
        deviceScaleFactor: 3,
        mobile: true,
        screenWidth: 390,
        screenHeight: 844,
        screenOrientation: { type: 'portraitPrimary', angle: 0 },
      });
      expect(cdp.send).toHaveBeenNthCalledWith(3, 'Emulation.setTouchEmulationEnabled', {
        enabled: true,
        maxTouchPoints: 5,
      });
      expect(cdp.send).toHaveBeenNthCalledWith(4, 'Emulation.setUserAgentOverride', {
        userAgent: MOBILE_PROFILE.userAgent,
      });
    });

    it('deviceProfile.hasTouch 为 false 时禁用触摸且 maxTouchPoints 为 0', async () => {
      const cdp = chromeCdp();
      const page = fakePage({ sessions: [cdp] });
      const profile: DeviceProfile = { ...MOBILE_PROFILE, hasTouch: false };
      const driver = new ChromePageDriver(
        createOptions(page.page, { target: 'browser', deviceProfile: profile })
      );

      await driver.initialize();

      expect(cdp.send).toHaveBeenCalledWith('Emulation.setTouchEmulationEnabled', {
        enabled: false,
        maxTouchPoints: 0,
      });
    });

    it('无 deviceProfile 时使用桌面默认指标、关闭触摸并清空 UA', async () => {
      const cdp = chromeCdp();
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(
        createOptions(page.page, {
          target: 'browser',
          viewport: { width: 1280, height: 800 },
          deviceProfile: null,
        })
      );

      await driver.initialize();

      expect(cdp.send.mock.calls.map(([method]) => method)).toEqual([
        'Emulation.setFocusEmulationEnabled',
        'Emulation.setDeviceMetricsOverride',
        'Emulation.setTouchEmulationEnabled',
        'Emulation.setUserAgentOverride',
      ]);
      expect(cdp.send).toHaveBeenNthCalledWith(2, 'Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: 1280,
        screenHeight: 800,
        screenOrientation: { type: 'landscapePrimary', angle: 90 },
      });
      expect(cdp.send).toHaveBeenNthCalledWith(3, 'Emulation.setTouchEmulationEnabled', { enabled: false });
      expect(cdp.send).toHaveBeenNthCalledWith(4, 'Emulation.setUserAgentOverride', { userAgent: '' });
    });

    it('focus emulation 失败被吞掉且不阻塞后续设备模拟', async () => {
      const cdp = chromeCdp();
      cdp.send.mockRejectedValueOnce(new Error('focus emulation unsupported'));
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));

      await expect(driver.initialize()).resolves.toBeUndefined();

      expect(cdp.send).toHaveBeenCalledTimes(4);
      expect(cdp.send).toHaveBeenNthCalledWith(2, 'Emulation.setDeviceMetricsOverride', expect.any(Object));
      expect(cdp.send).toHaveBeenNthCalledWith(3, 'Emulation.setTouchEmulationEnabled', { enabled: false });
      expect(cdp.send).toHaveBeenNthCalledWith(4, 'Emulation.setUserAgentOverride', { userAgent: '' });
      expect(page.newCDPSession).toHaveBeenCalledTimes(1);
    });

    it('applyViewport 复用常驻 CDP 会话并更新设备指标', async () => {
      const cdp = chromeCdp();
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));

      await driver.initialize();
      cdp.send.mockClear();
      await driver.applyViewport({ width: 1440, height: 900 });

      expect(page.newCDPSession).toHaveBeenCalledTimes(1);
      expect(cdp.send.mock.calls.map(([method]) => method)).toEqual([
        'Emulation.setDeviceMetricsOverride',
        'Emulation.setTouchEmulationEnabled',
        'Emulation.setUserAgentOverride',
      ]);
      expect(cdp.send).toHaveBeenNthCalledWith(1, 'Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: 1440,
        screenHeight: 900,
        screenOrientation: { type: 'landscapePrimary', angle: 90 },
      });
    });
  });

  describe('screenshot', () => {
    it('无目标时直接走 Page.captureScreenshot，png 不带 quality 或 clip', async () => {
      const cdp = chromeCdp();
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      cdp.send.mockClear();

      const buffer = await driver.screenshot(null, { format: 'png', quality: 90 });

      expect(buffer.equals(CHROME_SHOT_BYTES)).toBe(true);
      expect(cdp.send).toHaveBeenCalledTimes(1);
      expect(cdp.send).toHaveBeenCalledWith('Page.captureScreenshot', { format: 'png' });
    });

    it('无目标时 jpeg 才携带 quality', async () => {
      const cdp = chromeCdp();
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      cdp.send.mockClear();

      await driver.screenshot(null, { format: 'jpeg', quality: 80 });
      expect(cdp.send).toHaveBeenLastCalledWith('Page.captureScreenshot', { format: 'jpeg', quality: 80 });

      await driver.screenshot(null, { format: 'jpeg' });
      expect(cdp.send).toHaveBeenLastCalledWith('Page.captureScreenshot', { format: 'jpeg' });
    });

    it('snapshot 目标滚动入视口并按页面坐标生成 clip，滚动失败也继续截图', async () => {
      vi.stubGlobal('window', { scrollX: 12, scrollY: 34 });
      const cdp = chromeCdp();
      const page = fakePage({ sessions: [cdp] });
      const handle = fakeElementHandle({ x: 5, y: 6, width: 100, height: 50 });
      handle.scrollIntoViewIfNeeded.mockRejectedValueOnce(new Error('not attached'));
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      cdp.send.mockClear();

      const buffer = await driver.screenshot({ kind: 'snapshot', handle: handle.handle }, { format: 'png' });

      expect(buffer.equals(CHROME_SHOT_BYTES)).toBe(true);
      expect(handle.scrollIntoViewIfNeeded).toHaveBeenCalledTimes(1);
      expect(handle.evaluate).toHaveBeenCalledTimes(1);
      expect(cdp.send).toHaveBeenCalledTimes(1);
      expect(cdp.send).toHaveBeenCalledWith('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        clip: { x: 17, y: 40, width: 100, height: 50, scale: 1 },
      });
    });

    it('selector 目标通过 locator 计算 clip 并保留 jpeg quality', async () => {
      vi.stubGlobal('window', { scrollX: 0, scrollY: 0 });
      const cdp = chromeCdp();
      const page = fakePage({ sessions: [cdp] });
      const locator = fakeLocator({ x: 8, y: 9, width: 20, height: 30 });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      cdp.send.mockClear();

      await driver.screenshot({ kind: 'selector', locator: locator.locator }, { format: 'jpeg', quality: 70 });

      expect(locator.scrollIntoViewIfNeeded).toHaveBeenCalledTimes(1);
      expect(locator.evaluate).toHaveBeenCalledTimes(1);
      expect(cdp.send).toHaveBeenCalledWith('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 70,
        captureBeyondViewport: true,
        clip: { x: 8, y: 9, width: 20, height: 30, scale: 1 },
      });
    });

    it('fullPage 使用 Page.getLayoutMetrics 的 cssContentSize 生成向上取整的 clip', async () => {
      const cdp = chromeCdp({
        'Page.getLayoutMetrics': () => ({
          cssContentSize: { width: 1024.2, height: 2048.9 },
          contentSize: { width: 999, height: 999 },
        }),
      });
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      cdp.send.mockClear();

      await driver.screenshot(null, { format: 'png', fullPage: true });

      expect(cdp.send.mock.calls.map(([method]) => method)).toEqual([
        'Page.getLayoutMetrics',
        'Page.captureScreenshot',
      ]);
      expect(cdp.send).toHaveBeenNthCalledWith(1, 'Page.getLayoutMetrics');
      expect(cdp.send).toHaveBeenNthCalledWith(2, 'Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 1025, height: 2049, scale: 1 },
      });
    });

    it('fullPage 缺少 cssContentSize 时回退 contentSize，尺寸下限钳到 1', async () => {
      const cdp = chromeCdp({
        'Page.getLayoutMetrics': () => ({ contentSize: { width: 640.2, height: 0 } }),
      });
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      cdp.send.mockClear();

      await driver.screenshot(null, { format: 'png', fullPage: true });

      expect(cdp.send).toHaveBeenNthCalledWith(2, 'Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 641, height: 1, scale: 1 },
      });
    });

    it('目标元素宽或高为 0 时抛 UserError（PAGE_ACTION_FAILED）且不调用 CDP 截图', async () => {
      vi.stubGlobal('window', { scrollX: 0, scrollY: 0 });
      const zeroSizeRects = [
        { x: 0, y: 0, width: 0, height: 40 },
        { x: 0, y: 0, width: 40, height: 0 },
      ];

      for (const rect of zeroSizeRects) {
        const cdp = chromeCdp();
        const page = fakePage({ sessions: [cdp] });
        const handle = fakeElementHandle(rect);
        const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
        await driver.initialize();
        cdp.send.mockClear();

        const error = await captureError(
          driver.screenshot({ kind: 'snapshot', handle: handle.handle }, { format: 'png' })
        );

        expect(error).toBeInstanceOf(UserError);
        expect((error as UserError).code).toBe('PAGE_ACTION_FAILED');
        expect(cdp.send).not.toHaveBeenCalled();
      }
    });

    it('omitBackground + png 时设置透明背景并在截图后恢复', async () => {
      const cdp = chromeCdp();
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      cdp.send.mockClear();

      const buffer = await driver.screenshot(null, { format: 'png', omitBackground: true });

      expect(buffer.equals(CHROME_SHOT_BYTES)).toBe(true);
      expect(cdp.send.mock.calls.map(([method]) => method)).toEqual([
        'Emulation.setDefaultBackgroundColorOverride',
        'Page.captureScreenshot',
        'Emulation.setDefaultBackgroundColorOverride',
      ]);
      expect(cdp.send).toHaveBeenNthCalledWith(1, 'Emulation.setDefaultBackgroundColorOverride', {
        color: { r: 0, g: 0, b: 0, a: 0 },
      });
      expect(cdp.send).toHaveBeenNthCalledWith(2, 'Page.captureScreenshot', { format: 'png' });
      expect(cdp.send).toHaveBeenNthCalledWith(3, 'Emulation.setDefaultBackgroundColorOverride', {});
    });

    it('omitBackground 仅对 png 生效：jpeg 或未开启时不改背景色', async () => {
      const cdp = chromeCdp();
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      cdp.send.mockClear();

      await driver.screenshot(null, { format: 'jpeg', omitBackground: true });
      expect(cdp.send.mock.calls.map(([method]) => method)).toEqual(['Page.captureScreenshot']);

      cdp.send.mockClear();
      await driver.screenshot(null, { format: 'png', omitBackground: false });
      expect(cdp.send.mock.calls.map(([method]) => method)).toEqual(['Page.captureScreenshot']);
    });

    it('captureScreenshot 失败时仍恢复背景色覆盖', async () => {
      const cdp = chromeCdp({
        'Page.captureScreenshot': () => {
          throw new Error('capture failed');
        },
      });
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      cdp.send.mockClear();

      await expect(driver.screenshot(null, { format: 'png', omitBackground: true })).rejects.toThrow(
        'capture failed'
      );

      expect(cdp.send.mock.calls.map(([method]) => method)).toEqual([
        'Emulation.setDefaultBackgroundColorOverride',
        'Page.captureScreenshot',
        'Emulation.setDefaultBackgroundColorOverride',
      ]);
      expect(cdp.send).toHaveBeenLastCalledWith('Emulation.setDefaultBackgroundColorOverride', {});
    });

    it('恢复背景色失败被吞掉，不影响截图结果', async () => {
      let overrideCalls = 0;
      const cdp = chromeCdp({
        'Emulation.setDefaultBackgroundColorOverride': () => {
          overrideCalls += 1;
          if (overrideCalls === 2) throw new Error('restore failed');
        },
      });
      const page = fakePage({ sessions: [cdp] });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      cdp.send.mockClear();

      const buffer = await driver.screenshot(null, { format: 'png', omitBackground: true });

      expect(buffer.equals(CHROME_SHOT_BYTES)).toBe(true);
      expect(overrideCalls).toBe(2);
    });
  });

  describe('dispose', () => {
    it('detach 常驻 CDP 会话，重复 dispose 不重复 detach，之后按需重建会话', async () => {
      const first = chromeCdp();
      const second = chromeCdp();
      const page = fakePage({ sessions: [first, second] });
      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      expect(first.detach).not.toHaveBeenCalled();

      await driver.dispose();
      expect(first.detach).toHaveBeenCalledTimes(1);

      await driver.dispose();
      expect(first.detach).toHaveBeenCalledTimes(1);

      await driver.screenshot(null, { format: 'png' });
      expect(page.newCDPSession).toHaveBeenCalledTimes(2);
      expect(second.send).toHaveBeenCalledWith('Emulation.setFocusEmulationEnabled', { enabled: true });
    });

    it('未初始化时 dispose 不报错，detach 失败被吞掉', async () => {
      const cdp = chromeCdp();
      cdp.detach.mockRejectedValueOnce(new Error('already detached'));
      const page = fakePage({ sessions: [cdp] });

      const uninitialized = new ChromePageDriver(createOptions(fakePage().page, { target: 'browser' }));
      await expect(uninitialized.dispose()).resolves.toBeUndefined();

      const driver = new ChromePageDriver(createOptions(page.page, { target: 'browser' }));
      await driver.initialize();
      await expect(driver.dispose()).resolves.toBeUndefined();
      expect(cdp.detach).toHaveBeenCalledTimes(1);
    });
  });
});
