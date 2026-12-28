/** CPU 节流 cpuThrottlingRate：driver 复用 CDP、未用不多发、dispose 恢复 1、emulate 重置/回滚/刷新回放。 */
import { EventEmitter } from 'node:events';
import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { ChromePageDriver, ElectronPageDriver } from '../src/drivers/PageDriver.ts';
import { McpPage } from '../src/McpPage.ts';

const viewport = { width: 1280, height: 800 };

function fakeDriverPage() {
  const send = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({}));
  const detach = vi.fn(async () => undefined);
  const session = { send, detach } as unknown as CDPSession;
  const newCDPSession = vi.fn(async () => session);
  const page = {
    context: () => ({ newCDPSession }),
    evaluate: async () => 1,
    setViewportSize: async () => undefined,
  } as unknown as Page;
  return { page, send, detach, newCDPSession };
}

describe('PageDriver CPU 节流', () => {
  it('Chrome driver 未用过不发 setCPUThrottlingRate；设置后 dispose 恢复 1 并复用同一 CDP', async () => {
    const { page, send, newCDPSession } = fakeDriverPage();
    const d1 = new ChromePageDriver({ page, target: 'browser', electronMode: null, viewport, deviceProfile: null });
    await d1.resetCpuThrottlingRate();
    await d1.dispose();
    expect(send.mock.calls.filter((c) => c[0] === 'Emulation.setCPUThrottlingRate')).toEqual([]);

    const d2 = new ChromePageDriver({ page, target: 'browser', electronMode: null, viewport, deviceProfile: null });
    await d2.setCpuThrottlingRate(4);
    expect(newCDPSession).toHaveBeenCalledTimes(1);
    await d2.setCpuThrottlingRate(6);
    expect(newCDPSession).toHaveBeenCalledTimes(1);
    await d2.dispose();
    const cpuCalls = send.mock.calls.filter((c) => c[0] === 'Emulation.setCPUThrottlingRate').map((c) => c[1]);
    expect(cpuCalls).toEqual([{ rate: 4 }, { rate: 6 }, { rate: 1 }]);
  });

  it('Electron attach driver 复用生命周期 #focusCdp 并在 dispose 时先恢复 1 再 detach', async () => {
    const sequence: string[] = [];
    const send = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
      sequence.push(method);
      return {};
    });
    const detach = vi.fn(async () => {
      sequence.push('detach');
    });
    const session = { send, detach } as unknown as CDPSession;
    const newCDPSession = vi.fn(async () => session);
    const page = { context: () => ({ newCDPSession }) } as unknown as Page;
    const d = new ElectronPageDriver({ page, target: 'electron', electronMode: 'attach', viewport, deviceProfile: null });
    await d.initialize();
    await d.setCpuThrottlingRate(3);
    expect(newCDPSession).toHaveBeenCalledTimes(1);
    await d.dispose();
    const cpuIdx = sequence.lastIndexOf('Emulation.setCPUThrottlingRate');
    const detachIdx = sequence.lastIndexOf('detach');
    expect(cpuIdx).toBeGreaterThanOrEqual(0);
    expect(detachIdx).toBeGreaterThan(cpuIdx);
    expect(send.mock.calls.filter((c) => c[0] === 'Emulation.setCPUThrottlingRate').map((c) => c[1])).toEqual([{ rate: 3 }, { rate: 1 }]);
    await expect(d.setCpuThrottlingRate(0.5)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

function setupMcpPage() {
  const state = { themeMode: 'light', cpuRate: 1 };
  const failCpuRateOnce = { value: null as number | null };
  const frame = { url: () => 'http://127.0.0.1:6806/stage/build/desktop/' };
  const emitter = new EventEmitter();
  const page = Object.assign(emitter, {
    context: () => ({
      browser: () => null,
      newCDPSession: async () => ({
        send: async (method: string, params?: { rate?: number }) => {
          if (method === 'Emulation.setCPUThrottlingRate') {
            const rate = params?.rate ?? 1;
            if (failCpuRateOnce.value !== null && rate === failCpuRateOnce.value) {
              failCpuRateOnce.value = null;
              throw new Error('CDP CPU throttle rejected');
            }
            state.cpuRate = rate;
          }
          return {};
        },
        detach: async () => undefined,
      }),
    }),
    mainFrame: () => frame,
    isClosed: () => false,
    url: frame.url,
    title: async () => 'SiYuan',
    reload: async () => {
      emitter.emit('framenavigated', frame);
      emitter.emit('load');
    },
    waitForFunction: async () => undefined,
    emulateMedia: async () => undefined,
    evaluate: async (fn: { name?: string }) => {
      const name = fn?.name;
      if (name === 'readAppearance') {
        return {
          frontend: 'desktop',
          themeMode: state.themeMode,
          uiDensity: 'default',
          mode: state.themeMode === 'dark' ? 1 : 0,
          compactMode: false,
          url: frame.url(),
          title: 'SiYuan',
          viewport: { width: 1280, height: 800, dpr: 1 },
        };
      }
      if (name === 'applyTheme') {
        state.themeMode = 'dark';
        return { ok: true };
      }
      return undefined;
    },
  });

  const mcpPage = new McpPage({
    id: 2,
    page: page as unknown as Page,
    context: {} as BrowserContext,
    contextKey: '__default__',
    target: 'browser',
    electronMode: null,
    frontend: 'desktop',
    viewport: { width: 1280, height: 800 },
    device: null,
    deviceProfile: null,
    allowInsecure: false,
  });
  // 记录 driver 发出的 CPU 速率以便断言
  const cpuRates: number[] = [];
  const driver = (mcpPage as unknown as { driver: { setCpuThrottlingRate: (rate: number) => Promise<void> } }).driver;
  const original = driver.setCpuThrottlingRate.bind(driver);
  driver.setCpuThrottlingRate = async (rate: number) => {
    cpuRates.push(rate);
    await original(rate);
  };
  return { mcpPage, cpuRates, state, failCpuRateOnce };
}

describe('emulate cpuThrottlingRate 整组替换、回滚与回放', () => {
  it('设置 >1、省略或传 1 重置，未节流时不重复多发 CDP', async () => {
    const { mcpPage, cpuRates } = setupMcpPage();
    await mcpPage.emulate({});
    expect(cpuRates).toEqual([]);

    const r1 = await mcpPage.emulate({ cpuThrottlingRate: 4 });
    expect((r1.overrides as { cpuThrottlingRate: number | null }).cpuThrottlingRate).toBe(4);
    expect(r1.changes).toContain('cpuThrottlingRate');
    expect(cpuRates).toEqual([4]);

    // 相同倍率不重复发
    cpuRates.length = 0;
    await mcpPage.emulate({ cpuThrottlingRate: 4 });
    expect(cpuRates).toEqual([]);

    const r2 = await mcpPage.emulate({ cpuThrottlingRate: 1 });
    expect((r2.overrides as { cpuThrottlingRate: number | null }).cpuThrottlingRate).toBeNull();
    expect(r2.changes).toContain('cpuThrottlingRate');
    expect(cpuRates).toEqual([1]);

    cpuRates.length = 0;
    await mcpPage.emulate({ cpuThrottlingRate: 2 });
    await mcpPage.emulate({});
    expect(cpuRates).toEqual([2, 1]);
    expect(mcpPage.overrides.cpuThrottlingRate).toBeNull();
    await mcpPage.dispose();
  });

  it('CPU 应用失败时回滚到之前的节流倍率，不提交新 override', async () => {
    const { mcpPage, cpuRates, failCpuRateOnce } = setupMcpPage();
    await mcpPage.emulate({ cpuThrottlingRate: 4 });
    cpuRates.length = 0;
    failCpuRateOnce.value = 2;
    await expect(mcpPage.emulate({ cpuThrottlingRate: 2 })).rejects.toMatchObject({ code: 'PAGE_ACTION_FAILED' });
    expect(cpuRates).toEqual([2, 4]);
    expect(mcpPage.overrides.cpuThrottlingRate).toBe(4);
    await mcpPage.dispose();
  });

  it('导航/刷新后回放 cpuThrottlingRate override，dispose 尽力恢复 1', async () => {
    const { mcpPage, cpuRates, state } = setupMcpPage();
    await mcpPage.emulate({ cpuThrottlingRate: 3 });
    cpuRates.length = 0;
    await mcpPage.navigate({ type: 'reload' });
    expect(cpuRates).toContain(3);
    expect(mcpPage.overrides.cpuThrottlingRate).toBe(3);
    await mcpPage.dispose();
    expect(state.cpuRate).toBe(1);
  });

  it('pageInfo.overrides 含 cpuThrottlingRate，校验 <1 报错 INVALID_ARGUMENT', async () => {
    const { mcpPage } = setupMcpPage();
    const info = await mcpPage.info();
    expect(info.overrides.cpuThrottlingRate).toBeNull();
    await expect(mcpPage.emulate({ cpuThrottlingRate: 0.5 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await mcpPage.dispose();
  });
});
