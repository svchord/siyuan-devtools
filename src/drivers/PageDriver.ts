/**
 * PageDriver：页面渲染级 target 差异的落点（视口/设备模拟、截图、focus emulation、bringToFront）。
 *
 * 窗口采纳/新建标签、close 解跟踪 vs 真关标签等页面生命周期差异由 McpContext / BrowserManager 处理；
 * PageDriver 只收敛单个已存在页面上的视口与截图行为。
 */
import type {
  CDPSession,
  ElectronApplication,
  ElementHandle,
  JSHandle,
  Locator,
  Page,
} from 'playwright-core';
import type { DeviceProfile } from '../config/device.ts';
import type { TargetKind } from '../config/target.ts';
import type { Viewport } from '../config/viewport.ts';
import type { ElectronMode } from '../types.ts';
import { UserError } from '../utils/errors.ts';
import { activateDesktopWindowByTitle, type WindowActivator } from '../utils/windowActivation.ts';

export type DriverScreenshotTarget = { kind: 'snapshot'; handle: ElementHandle } | { kind: 'selector'; locator: Locator };

export interface DriverScreenshotOptions {
  fullPage?: boolean | undefined;
  format: 'png' | 'jpeg';
  quality?: number | undefined;
  omitBackground?: boolean | undefined;
}

export interface PageDriver {
  readonly kind: TargetKind;
  /** 页面打开后的 target 初始化（browser 设备模拟 / electron focus emulation）。 */
  initialize(): Promise<void>;
  /** 应用视口（不含 settle / readActualViewport，由 McpPage 统一做）。 */
  applyViewport(viewport: Viewport): Promise<void>;
  screenshot(target: DriverScreenshotTarget | null, options: DriverScreenshotOptions): Promise<Buffer>;
  bringToFront(): Promise<void>;
  /** 设置 CPU 节流倍率（>=1；1 为关闭节流），复用本页生命周期 CDP 会话。 */
  setCpuThrottlingRate(rate: number): Promise<void>;
  /** 仅在本 driver 曾设置过非 1 节流时尽力恢复为 1（未使用过不发 CDP）。 */
  resetCpuThrottlingRate(): Promise<void>;
  /** 释放 driver 持有的 CDP 会话等资源。 */
  dispose(): Promise<void>;
}

export interface CreatePageDriverOptions {
  page: Page;
  target: TargetKind;
  electronMode: ElectronMode | null;
  electronApp?: ElectronApplication | null | undefined;
  /** 仅测试注入；attach 模式默认按页面标题激活系统窗口。 */
  activateWindow?: WindowActivator | undefined;
  viewport: Viewport;
  deviceProfile: DeviceProfile | null;
}

/** Chrome 页面：常驻 CDP 会话做设备模拟与截图。 */
export class ChromePageDriver implements PageDriver {
  readonly kind = 'browser' as const;
  readonly #page: Page;
  readonly #deviceProfile: DeviceProfile | null;
  #deviceCdp: CDPSession | null = null;
  #cpuThrottlingRate: number | null = null;
  readonly #initialViewport: Viewport;

  constructor(options: CreatePageDriverOptions) {
    this.#page = options.page;
    this.#deviceProfile = options.deviceProfile;
    this.#initialViewport = options.viewport;
  }

  async initialize(): Promise<void> {
    await this.#applyDeviceMetrics(this.#initialViewport);
  }

  async #ensureDeviceCdp(): Promise<CDPSession> {
    if (!this.#deviceCdp) {
      const session = await this.#page.context().newCDPSession(this.#page);
      this.#deviceCdp = session;
      try {
        // 有头窗口被遮挡或在后台时，浏览器可能节流 rAF/动画；模拟聚焦让动画测量稳定。
        await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      } catch {
        // 旧版 Chromium 不支持时忽略，不影响页面打开。
      }
    }
    return this.#deviceCdp;
  }

  async #applyDeviceMetrics(viewport: Viewport): Promise<void> {
    const session = await this.#ensureDeviceCdp();
    const profile = this.#deviceProfile;
    if (profile) {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: profile.deviceScaleFactor,
        mobile: profile.mobile,
        screenWidth: profile.screenWidth,
        screenHeight: profile.screenHeight,
        screenOrientation: { type: 'portraitPrimary', angle: 0 },
      });
      await session.send('Emulation.setTouchEmulationEnabled', {
        enabled: profile.hasTouch,
        maxTouchPoints: profile.hasTouch ? 5 : 0,
      });
      await session.send('Emulation.setUserAgentOverride', { userAgent: profile.userAgent });
    } else {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: viewport.width,
        screenHeight: viewport.height,
        screenOrientation: { type: 'landscapePrimary', angle: 90 },
      });
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await session.send('Emulation.setUserAgentOverride', { userAgent: '' });
    }
  }

  async applyViewport(viewport: Viewport): Promise<void> {
    await this.#applyDeviceMetrics(viewport);
  }

  async screenshot(target: DriverScreenshotTarget | null, options: DriverScreenshotOptions): Promise<Buffer> {
    const cdp = await this.#ensureDeviceCdp();
    const params: {
      format: 'png' | 'jpeg';
      quality?: number;
      clip?: { x: number; y: number; width: number; height: number; scale: number };
      captureBeyondViewport?: boolean;
    } = { format: options.format };
    if (options.format === 'jpeg' && options.quality !== undefined) params.quality = options.quality;
    if (target) {
      let rect: { x: number; y: number; width: number; height: number };
      if (target.kind === 'snapshot') {
        await target.handle.scrollIntoViewIfNeeded().catch(() => undefined);
        rect = await target.handle.evaluate((el: Element) => {
          const r = el.getBoundingClientRect();
          return { x: r.x + window.scrollX, y: r.y + window.scrollY, width: r.width, height: r.height };
        });
      } else {
        await target.locator.scrollIntoViewIfNeeded().catch(() => undefined);
        rect = await target.locator.evaluate((el: Element) => {
          const r = el.getBoundingClientRect();
          return { x: r.x + window.scrollX, y: r.y + window.scrollY, width: r.width, height: r.height };
        });
      }
      if (!(rect.width > 0 && rect.height > 0)) {
        throw new UserError('目标元素当前不可见或尺寸为 0，无法截图', 'PAGE_ACTION_FAILED');
      }
      params.captureBeyondViewport = true;
      params.clip = { ...rect, scale: 1 };
    } else if (options.fullPage) {
      const metrics = await cdp.send('Page.getLayoutMetrics');
      const content = metrics.cssContentSize ?? metrics.contentSize;
      params.captureBeyondViewport = true;
      params.clip = {
        x: 0,
        y: 0,
        width: Math.max(1, Math.ceil(content.width)),
        height: Math.max(1, Math.ceil(content.height)),
        scale: 1,
      };
    }
    const transparent = options.omitBackground === true && options.format === 'png';
    if (transparent) {
      await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    }
    try {
      // 直接走当前常驻 CDP 会话截图，避免 Playwright page.screenshot 重置设备/视口模拟。
      const { data } = await cdp.send('Page.captureScreenshot', params);
      return Buffer.from(data, 'base64');
    } finally {
      if (transparent) await cdp.send('Emulation.setDefaultBackgroundColorOverride', {}).catch(() => undefined);
    }
  }

  async bringToFront(): Promise<void> {
    await this.#page.bringToFront();
  }

  async setCpuThrottlingRate(rate: number): Promise<void> {
    if (!Number.isFinite(rate) || rate < 1) {
      throw new UserError(`cpuThrottlingRate 必须是 >=1 的有限数：${String(rate)}`, 'INVALID_ARGUMENT');
    }
    const cdp = await this.#ensureDeviceCdp();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    this.#cpuThrottlingRate = rate;
  }

  async resetCpuThrottlingRate(): Promise<void> {
    if (this.#cpuThrottlingRate === null || this.#cpuThrottlingRate === 1) return;
    const cdp = this.#deviceCdp;
    if (!cdp) return;
    try {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
      this.#cpuThrottlingRate = 1;
    } catch {
      // 尽力恢复；会话断开时忽略。
    }
  }

  async dispose(): Promise<void> {
    const deviceCdp = this.#deviceCdp;
    this.#deviceCdp = null;
    if (deviceCdp) {
      if (this.#cpuThrottlingRate !== null && this.#cpuThrottlingRate !== 1) {
        await deviceCdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => undefined);
      }
      await deviceCdp.detach().catch(() => undefined);
    }
    this.#cpuThrottlingRate = null;
  }
}

/** Electron 页面：launch 模式用 BrowserWindow；attach 模式用 CDP 模拟视口（保持原 DPR）。 */
export class ElectronPageDriver implements PageDriver {
  readonly kind = 'electron' as const;
  readonly #page: Page;
  readonly #mode: ElectronMode;
  readonly #app: ElectronApplication | null;
  readonly #activateWindow: WindowActivator;
  #attachCdp: CDPSession | null = null;
  #attachDpr: number | null = null;
  #focusCdp: CDPSession | null = null;
  #cpuThrottlingRate: number | null = null;

  constructor(options: CreatePageDriverOptions) {
    this.#page = options.page;
    this.#mode = options.electronMode ?? 'launch';
    this.#app = options.electronApp ?? null;
    this.#activateWindow = options.activateWindow ?? activateDesktopWindowByTitle;
  }

  async initialize(): Promise<void> {
    if (this.#focusCdp) return;
    try {
      const session = await this.#page.context().newCDPSession(this.#page);
      this.#focusCdp = session;
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch {
      // Electron/CDP 版本不支持时忽略，不影响页面打开。
      await this.#focusCdp?.detach().catch(() => undefined);
      this.#focusCdp = null;
    }
  }

  async applyViewport(viewport: Viewport): Promise<void> {
    if (this.#mode === 'launch' && this.#app) {
      let windowHandle: JSHandle | null = null;
      try {
        windowHandle = await this.#app.browserWindow(this.#page);
        await windowHandle.evaluate(
          (target: any, size: { width: number; height: number }) => {
            if (target.isMaximized()) target.unmaximize();
            target.setContentSize(size.width, size.height);
          },
          viewport
        );
        return;
      } catch {
        await this.#page.setViewportSize(viewport);
        return;
      } finally {
        if (windowHandle) await windowHandle.dispose().catch(() => undefined);
      }
    }
    if (this.#mode === 'attach') {
      await this.#applyAttachViewport(viewport);
      return;
    }
    await this.#page.setViewportSize(viewport);
  }

  async #applyAttachViewport(viewport: Viewport): Promise<void> {
    try {
      const dpr =
        this.#attachDpr ??
        (await this.#page.evaluate(() => {
          const value = window.devicePixelRatio;
          return Number.isFinite(value) && value > 0 ? value : 1;
        }));
      if (!this.#attachCdp) this.#attachCdp = await this.#page.context().newCDPSession(this.#page);
      this.#attachDpr = dpr;
      await this.#attachCdp.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: dpr,
        mobile: false,
        screenWidth: viewport.width,
        screenHeight: viewport.height,
        screenOrientation: { type: 'landscapePrimary', angle: 90 },
      });
      await this.#attachCdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    } catch {
      await this.#page.setViewportSize(viewport);
    }
  }

  async screenshot(target: DriverScreenshotTarget | null, options: DriverScreenshotOptions): Promise<Buffer> {
    const screenshotOptions: { type: 'png' | 'jpeg'; omitBackground: boolean; quality?: number } = {
      type: options.format,
      omitBackground: options.omitBackground === true,
    };
    if (options.format === 'jpeg' && options.quality !== undefined) screenshotOptions.quality = options.quality;
    if (target) {
      return target.kind === 'snapshot'
        ? await target.handle.screenshot(screenshotOptions)
        : await target.locator.screenshot(screenshotOptions);
    }
    return await this.#page.screenshot({ ...screenshotOptions, fullPage: options.fullPage === true });
  }

  async bringToFront(): Promise<void> {
    if (this.#mode === 'launch' && this.#app) {
      let windowHandle: JSHandle | null = null;
      try {
        windowHandle = await this.#app.browserWindow(this.#page);
        await windowHandle.evaluate((target: any) => {
          target.show();
          target.focus();
        });
        return;
      } catch {
        // 窗口已关闭等场景退回 Playwright 的 bringToFront。
      } finally {
        if (windowHandle) await windowHandle.dispose().catch(() => undefined);
      }
    }
    if (this.#mode === 'attach') {
      // CDP Page.bringToFront 在 Electron 里只聚焦 renderer，不会激活系统窗口。
      try {
        const title = await this.#page.title();
        await this.#activateWindow(title);
      } catch {
        // 窗口标题读取失败或无桌面激活能力时，保留页面级聚焦。
      }
    }
    await this.#page.bringToFront();
  }

  async #ensureCpuCdp(): Promise<CDPSession> {
    if (this.#focusCdp) return this.#focusCdp;
    if (this.#attachCdp) return this.#attachCdp;
    this.#attachCdp = await this.#page.context().newCDPSession(this.#page);
    return this.#attachCdp;
  }

  async setCpuThrottlingRate(rate: number): Promise<void> {
    if (!Number.isFinite(rate) || rate < 1) {
      throw new UserError(`cpuThrottlingRate 必须是 >=1 的有限数：${String(rate)}`, 'INVALID_ARGUMENT');
    }
    const cdp = await this.#ensureCpuCdp();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    this.#cpuThrottlingRate = rate;
  }

  async resetCpuThrottlingRate(): Promise<void> {
    if (this.#cpuThrottlingRate === null || this.#cpuThrottlingRate === 1) return;
    const cdp = this.#focusCdp ?? this.#attachCdp;
    if (!cdp) return;
    try {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
      this.#cpuThrottlingRate = 1;
    } catch {
      // 尽力恢复。
    }
  }

  async dispose(): Promise<void> {
    const cpuCdp = this.#focusCdp ?? this.#attachCdp;
    if (cpuCdp && this.#cpuThrottlingRate !== null && this.#cpuThrottlingRate !== 1) {
      await cpuCdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => undefined);
    }
    this.#cpuThrottlingRate = null;
    const attachCdp = this.#attachCdp;
    this.#attachCdp = null;
    if (attachCdp) await attachCdp.detach().catch(() => undefined);
    const focusCdp = this.#focusCdp;
    this.#focusCdp = null;
    if (focusCdp) await focusCdp.detach().catch(() => undefined);
  }
}

export function createPageDriver(options: CreatePageDriverOptions): PageDriver {
  return options.target === 'browser' ? new ChromePageDriver(options) : new ElectronPageDriver(options);
}
