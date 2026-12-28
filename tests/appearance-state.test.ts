/** requested（override）与 observed（页面现状）分离：不缓存观察值，导航与外部刷新只回放显式 override。 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import { AppearanceController, observedDensityOf } from '../src/page/appearance/AppearanceController.ts';
import { applyDensity } from '../src/page-scripts/appearance.ts';
import { McpPage } from '../src/McpPage.ts';

import { makeMcpPage } from './helpers/mcpPage.ts';
interface SetupBehavior {
  theme?: 'ok' | 'fail' | 'stale';
  density?: 'ok' | 'ignore';
  initialDensity?: 'default' | 'compact';
  frontend?: 'app' | 'desktop' | 'mobile';
}

function setup(behavior: SetupBehavior = {}) {
  const applied: string[] = [];
  const state: { themeMode: string; uiDensity: string } = {
    themeMode: 'light',
    uiDensity: behavior.initialDensity ?? 'default',
  };
  const frontend = behavior.frontend ?? 'app';
  const viewportSize = { width: 1280, height: 800 };
  const frame = { url: () => `http://127.0.0.1:6806/stage/build/${frontend}/` };
  const emitter = new EventEmitter();
  const page = Object.assign(emitter, {
    mainFrame: () => frame,
    isClosed: () => false,
    url: frame.url,
    title: async () => 'SiYuan',
    emulateMedia: async () => undefined,
    reload: async () => {
      emitter.emit('framenavigated', frame);
      emitter.emit('load');
    },
    waitForFunction: async () => undefined,
    evaluate: async (fn: (...args: never[]) => unknown, arg?: unknown) => {
      const name = fn?.name;
      if (name === 'readAppearance') {
        return {
          frontend,
          themeMode: state.themeMode,
          uiDensity: state.uiDensity,
          mode: state.themeMode === 'dark' ? 1 : 0,
          compactMode: state.uiDensity === 'compact',
          url: frame.url(),
          title: 'SiYuan',
          viewport: { ...viewportSize, dpr: 1 },
        };
      }
      if (name === 'applyTheme') {
        applied.push(`theme:${String(arg)}`);
        if (behavior.theme === 'fail') return { ok: false, failures: ['切换超时'] };
        if (behavior.theme !== 'stale') state.themeMode = String(arg);
        return { ok: true };
      }
      if (name === 'applyDensity') {
        applied.push(`density:${String(arg)}`);
        if (behavior.density !== 'ignore') state.uiDensity = String(arg);
        return { ok: true };
      }
      return undefined;
    },
  });
  const mcpPage = makeMcpPage(page as unknown as Page, {
    id: 1,
    context: {} as BrowserContext,
    contextKey: null,
    target: 'browser',
    electronMode: null,
    frontend,
    viewport: { width: 1280, height: 800 },
    device: null,
    deviceProfile: null,
    allowInsecure: false,
  });
  return { mcpPage, applied, state, page, viewportSize };
}

function setupViewport(mcpPage: McpPage, viewportSize: { width: number; height: number }) {
  return vi.spyOn(mcpPage, 'applyViewport').mockImplementation(async (viewport) => {
    viewportSize.width = viewport.width;
    viewportSize.height = viewport.height;
    mcpPage.viewport = { ...viewportSize };
    return { ...viewportSize };
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const EMPTY_OVERRIDES = { viewport: null, theme: null, density: null, colorScheme: null, reducedMotion: null, cpuThrottlingRate: null };

describe('外观状态 requested vs observed', () => {
  it('没有显式 override 时，导航不会把观察到的主题强加回页面', async () => {
    const { mcpPage, applied, state } = setup();
    const before = await mcpPage.info(true);
    expect(before.theme).toBe('light');
    expect(before.overrides).toEqual(EMPTY_OVERRIDES);

    // 模拟用户在思源里自己改了主题：observed 变了，但 override 仍是空。
    state.themeMode = 'dark';
    const afterChange = await mcpPage.info(true);
    expect(afterChange.theme).toBe('dark');
    expect(afterChange.overrides).toEqual(EMPTY_OVERRIDES);

    await mcpPage.navigate({ type: 'reload' });
    expect(applied).toEqual([]);
  });

  it('emulate 写入显式 override，导航后只回放这份 override', async () => {
    const { mcpPage, applied } = setup();
    await mcpPage.emulate({ theme: 'dark', density: 'compact' });
    expect(applied).toContain('theme:dark');
    expect(applied).toContain('density:compact');
    const afterEmulate = await mcpPage.info(true);
    expect(afterEmulate.overrides).toEqual({ ...EMPTY_OVERRIDES, theme: 'dark', density: 'compact' });
    expect(afterEmulate.theme).toBe('dark');

    applied.length = 0;
    await mcpPage.navigate({ type: 'reload' });
    expect(applied).toContain('theme:dark');
    expect(applied).toContain('density:compact');
  });

  it('applyInitialAppearance 只记录传入的 override，不把读到的现状写进状态', async () => {
    const { mcpPage, applied } = setup();
    await mcpPage.applyInitialAppearance(null, null);
    expect(applied).toEqual([]);
    const info = await mcpPage.info(true);
    expect(info.theme).toBe('light');
    expect(info.overrides).toEqual(EMPTY_OVERRIDES);
  });

  it('复用窗口时切换外观失败，不把失败的主题或密度带入下一次回放', async () => {
    const behavior: SetupBehavior = {};
    const { mcpPage, applied, page } = setup(behavior);
    await mcpPage.applyInitialAppearance('light', null);
    behavior.theme = 'fail';
    await expect(mcpPage.applyInitialAppearance('dark', 'compact')).rejects.toMatchObject({
      code: 'PAGE_ACTION_FAILED',
    });
    expect(mcpPage.overrides).toEqual({ ...EMPTY_OVERRIDES, theme: 'light' });
    expect(applied).toEqual(['theme:light', 'theme:dark', 'theme:light']);
    behavior.theme = 'ok';
    applied.length = 0;
    page.emit('framenavigated', page.mainFrame());
    page.emit('load');
    await mcpPage.waitSetup();
    expect(applied).toEqual(['theme:light']);
    await mcpPage.dispose();
  });

  it('load 等待超时后，仍允许同一文档的显式导航在就绪后回放外观', async () => {
    const { mcpPage, applied, page } = setup();
    await mcpPage.applyInitialAppearance('dark', null);
    applied.length = 0;
    vi.spyOn(mcpPage, 'maybeWaitForReady').mockRejectedValueOnce(new Error('load timeout'));
    const reload = page.reload;
    page.reload = async () => {
      await reload();
      await mcpPage.waitSetup();
    };
    await mcpPage.navigate({ type: 'reload', timeout: 30_000 });
    expect(applied).toEqual(['theme:dark']);
    await mcpPage.dispose();
  });

  it('内核广播 reloadui 触发的外部 load 自动回放本页 theme/density override', async () => {
    const { mcpPage, applied, state, page: emitter } = setup({ frontend: 'desktop' });
    const frame = emitter.mainFrame();

    emitter.emit('framenavigated', frame);
    emitter.emit('load');
    await mcpPage.applyInitialAppearance('dark', 'compact');
    emitter.emit('load');
    await mcpPage.waitSetup();
    expect(applied).toEqual(['theme:dark', 'density:compact']);
    applied.length = 0;
    await mcpPage.navigate({ type: 'reload' });
    await mcpPage.waitSetup();
    expect(applied).toEqual(['theme:dark', 'density:compact']);
    applied.length = 0;
    emitter.emit('framenavigated', frame);
    // 模拟内核 reloadui 广播导致的 location.reload：内核 conf 把外观重置回 light/default。
    state.themeMode = 'light';
    state.uiDensity = 'default';
    emitter.emit('load');

    await vi.waitFor(() => {
      expect(state.themeMode).toBe('dark');
      expect(state.uiDensity).toBe('compact');
    });
    expect(applied).toEqual(['theme:dark', 'density:compact']);
    await mcpPage.dispose();
    expect(emitter.listenerCount('load')).toBe(0);
  });
});

describe('emulate 整组替换', () => {
  it('没传的字段被清除并回退到首次 override 前的 baseline', async () => {
    const { mcpPage, applied, state } = setup();
    await mcpPage.applyInitialAppearance(null, null);
    await mcpPage.emulate({ theme: 'dark', density: 'compact' });
    expect(mcpPage.overrides.theme).toBe('dark');
    expect(mcpPage.overrides.density).toBe('compact');

    applied.length = 0;
    await mcpPage.emulate({ theme: 'dark' });
    expect(mcpPage.overrides.theme).toBe('dark');
    expect(mcpPage.overrides.density).toBeNull();
    expect(state.uiDensity).toBe('default');
    expect(applied).toContain('density:default');
    expect(mcpPage.overrides.colorScheme).toBeNull();
  });

  it('主题切换失败时报 PAGE_ACTION_FAILED，不提交新 override 并回滚已应用部分', async () => {
    const { mcpPage, applied } = setup({ theme: 'fail' });
    await expect(mcpPage.emulate({ theme: 'dark', density: 'compact' })).rejects.toMatchObject({
      code: 'PAGE_ACTION_FAILED',
      message: expect.stringContaining('切换主题失败'),
    });
    expect(mcpPage.overrides).toEqual(EMPTY_OVERRIDES);
    // 失败后回滚：尝试把主题恢复为 baseline，而不是留下半应用状态。
    expect(applied).toEqual(['theme:dark', 'theme:light']);
  });

  it('应用后现读外观与期望不一致时报错并回滚', async () => {
    const { mcpPage, applied } = setup({ theme: 'stale' });
    await expect(mcpPage.emulate({ theme: 'dark' })).rejects.toMatchObject({
      code: 'PAGE_ACTION_FAILED',
      message: expect.stringContaining('外观校验失败'),
    });
    expect(mcpPage.overrides).toEqual(EMPTY_OVERRIDES);
    expect(applied).toEqual(['theme:dark', 'theme:light']);
  });

  it('compact 密度的页面调用空 emulate 不会误报校验失败', async () => {
    const { mcpPage, applied } = setup({ initialDensity: 'compact' });
    const result = await mcpPage.emulate({});
    expect(result.overrides).toEqual(EMPTY_OVERRIDES);
    expect(result.appearance).toMatchObject({ uiDensity: 'compact' });
    expect(applied).toEqual([]);
    expect(mcpPage.overrides).toEqual(EMPTY_OVERRIDES);
  });

  it('移动端禁用 density=compact', async () => {
    const { mcpPage, applied } = setup({ frontend: 'mobile' });
    await expect(mcpPage.emulate({ density: 'compact' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(applied).toEqual([]);
  });

  it('baseline 记录首次 override 前的真实视口，清空 override 时恢复真实视口', async () => {
    let actualViewport = { width: 1536, height: 816 };
    const appliedViewports: Array<{ width: number; height: number }> = [];
    const controller = new AppearanceController({
      page: {
        evaluate: async (fn: { name?: string }) =>
          fn?.name === 'readAppearance'
            ? {
                frontend: 'app',
                themeMode: 'light',
                uiDensity: null,
                url: 'http://127.0.0.1:6806/stage/build/app/',
                title: 'SiYuan',
                viewport: { ...actualViewport, dpr: 2 },
              }
            : undefined,
      } as unknown as Page,
      frontend: 'app',
      initialViewport: { width: 1600, height: 1000 },
      applyViewport: async (viewport) => {
        appliedViewports.push(viewport);
        actualViewport = { ...viewport };
        return actualViewport;
      },
      settle: async () => undefined,
    });

    await controller.emulate({ viewport: '390x844' });
    expect(appliedViewports.at(-1)).toEqual({ width: 390, height: 844 });

    await controller.emulate({});
    expect(appliedViewports.at(-1)).toEqual({ width: 1536, height: 816 });
  });

  it('emulate(viewport) → resize → 再次 emulate 同 viewport：按实际视口恢复且 changes 含 viewport，resize 不改 override', async () => {
    const { mcpPage, viewportSize } = setup();
    const applySpy = setupViewport(mcpPage, viewportSize);
    try {
      const first = await mcpPage.emulate({ viewport: '390x844' });
      expect(first.changes).toContain('viewport');
      expect(viewportSize).toEqual({ width: 390, height: 844 });

      await mcpPage.resize(1024, 768);
      expect(viewportSize).toEqual({ width: 1024, height: 768 });
      expect(mcpPage.overrides.viewport).toEqual({ width: 390, height: 844 });

      applySpy.mockClear();
      const second = await mcpPage.emulate({ viewport: '390x844' });
      expect(second.changes).toContain('viewport');
      expect(applySpy).toHaveBeenCalledWith({ width: 390, height: 844 });
      expect(viewportSize).toEqual({ width: 390, height: 844 });
      expect(second.appearance).toMatchObject({ viewport: { width: 390, height: 844 } });
    } finally {
      applySpy.mockRestore();
      await mcpPage.dispose();
    }
  });

  it('实际视口已与目标一致（含小数取整后一致）时跳过 applyViewport', async () => {
    const { mcpPage, viewportSize } = setup();
    viewportSize.width = 390.2;
    viewportSize.height = 844.1;
    const applySpy = setupViewport(mcpPage, viewportSize);
    try {
      const result = await mcpPage.emulate({ viewport: '390x844' });
      expect(result.changes).not.toContain('viewport');
      expect(applySpy).not.toHaveBeenCalled();
      expect(mcpPage.overrides.viewport).toEqual({ width: 390, height: 844 });
    } finally {
      applySpy.mockRestore();
      await mcpPage.dispose();
    }
  });

  it('无 viewport 请求且无旧 viewport override 时，改主题不重置用户 resize 的尺寸', async () => {
    const { mcpPage, viewportSize } = setup();
    const applySpy = setupViewport(mcpPage, viewportSize);
    try {
      // resize 前先触发一次 baseline 捕获（1280x800），使 1440x900 与 baseline 不同，能检出误回退 baseline 的重置。
      await mcpPage.emulate({});
      await mcpPage.resize(1440, 900);
      applySpy.mockClear();
      const result = await mcpPage.emulate({ theme: 'dark' });
      expect(applySpy).not.toHaveBeenCalled();
      expect(result.changes).not.toContain('viewport');
      expect(viewportSize).toEqual({ width: 1440, height: 900 });
      expect(mcpPage.overrides).toMatchObject({ theme: 'dark', viewport: null });
    } finally {
      applySpy.mockRestore();
      await mcpPage.dispose();
    }
  });

  it('清除旧 viewport override 时按实际尺寸漂移恢复 baseline', async () => {
    const { mcpPage, viewportSize } = setup();
    const applySpy = setupViewport(mcpPage, viewportSize);
    try {
      await mcpPage.emulate({ viewport: '390x844' });
      await mcpPage.resize(1600, 950);
      applySpy.mockClear();

      const result = await mcpPage.emulate({ theme: 'dark' });
      expect(result.changes).toContain('viewport');
      expect(applySpy).toHaveBeenCalledWith({ width: 1280, height: 800 });
      expect(viewportSize).toEqual({ width: 1280, height: 800 });
      expect(mcpPage.overrides).toMatchObject({ theme: 'dark', viewport: null });
    } finally {
      applySpy.mockRestore();
      await mcpPage.dispose();
    }
  });

  it('回滚也不因缓存目标尺寸相同而误跳过外部漂移', async () => {
    const { mcpPage, page, viewportSize } = setup();
    const applySpy = setupViewport(mcpPage, viewportSize);
    try {
      await mcpPage.emulate({ viewport: '390x844' });
      expect(viewportSize).toEqual({ width: 390, height: 844 });

      // media 设置阶段外部尺寸漂移到 1024x768 且随后抛错：attempted.viewport 与 committed.viewport 相同，但回滚必须按实际尺寸恢复。
      const mediaSpy = vi.spyOn(page, 'emulateMedia').mockImplementationOnce(async () => {
        viewportSize.width = 1024;
        viewportSize.height = 768;
        throw new Error('emulateMedia failed');
      });
      try {
        await expect(mcpPage.emulate({ viewport: '390x844', colorScheme: 'dark' })).rejects.toThrow('emulateMedia failed');
      } finally {
        mediaSpy.mockRestore();
      }
      expect(mcpPage.overrides.viewport).toEqual({ width: 390, height: 844 });
      expect(mcpPage.overrides.colorScheme).toBeNull();
      expect(viewportSize).toEqual({ width: 390, height: 844 });
    } finally {
      applySpy.mockRestore();
      await mcpPage.dispose();
    }
  });

  it('驱动应用视口后实际尺寸没有生效时返回 PAGE_ACTION_FAILED 且不提交新 override', async () => {
    const { mcpPage, viewportSize } = setup();
    const applySpy = setupViewport(mcpPage, viewportSize);
    applySpy.mockImplementationOnce(async () => ({ ...viewportSize }));
    try {
      await expect(mcpPage.emulate({ viewport: '390x844' })).rejects.toMatchObject({
        code: 'PAGE_ACTION_FAILED',
        message: expect.stringContaining('viewport'),
      });
      expect(mcpPage.overrides).toEqual(EMPTY_OVERRIDES);
      expect(viewportSize).toEqual({ width: 1280, height: 800 });
    } finally {
      applySpy.mockRestore();
      await mcpPage.dispose();
    }
  });

  it('回读视口无效时先尝试应用，最终仍读不到则报“无法读取”而非 0x0', async () => {
    const { mcpPage, page, viewportSize } = setup();
    const applySpy = setupViewport(mcpPage, viewportSize);
    const realEvaluate = page.evaluate;
    const evaluateSpy = vi.spyOn(page, 'evaluate').mockImplementation(async (fn: (...args: never[]) => unknown, arg?: unknown) => {
      if (fn?.name === 'readAppearance' && applySpy.mock.calls.length > 0) {
        return {
          frontend: 'app',
          themeMode: 'light',
          uiDensity: 'default',
          mode: 0,
          compactMode: false,
          url: page.url(),
          title: 'SiYuan',
          viewport: { width: Number.NaN, height: 0, dpr: 1 },
        };
      }
      return realEvaluate(fn, arg);
    });
    try {
      const error = (await mcpPage.emulate({ viewport: '390x844' }).catch((err: unknown) => err)) as Error & { code?: string };
      expect(error.code).toBe('PAGE_ACTION_FAILED');
      expect(error.message).toContain('viewport');
      expect(error.message).toContain('无法读取');
      expect(error.message).not.toContain('0x0');
      expect(applySpy).toHaveBeenCalledWith({ width: 390, height: 844 });
      expect(mcpPage.overrides).toEqual(EMPTY_OVERRIDES);
    } finally {
      evaluateSpy.mockRestore();
      applySpy.mockRestore();
      await mcpPage.dispose();
    }
  });
});

describe('density 非循环交叉校验', () => {
  it('data-ui-density 与内存 appearance.compactMode 不一致时返回 null，emulate 校验拒绝', async () => {
    expect(observedDensityOf({ uiDensity: 'compact', compactMode: false })).toBeNull();
    expect(observedDensityOf({ uiDensity: 'compact', compactMode: true })).toBe('compact');
    expect(observedDensityOf({ uiDensity: null, compactMode: false })).toBe('default');

    const controller = new AppearanceController({
      page: {
        evaluate: async (fn: { name?: string }) =>
          fn?.name === 'readAppearance'
            ? {
                frontend: 'desktop',
                themeMode: 'light',
                uiDensity: 'compact',
                compactMode: false,
                mode: 0,
                url: 'http://127.0.0.1:6806/stage/build/desktop/',
                title: 'SiYuan',
                viewport: { width: 1280, height: 800, dpr: 1 },
              }
            : undefined,
      } as unknown as Page,
      frontend: 'desktop',
      initialViewport: { width: 1280, height: 800 },
      applyViewport: async (viewport) => viewport,
      settle: async () => undefined,
    });
    await expect(controller.emulate({ density: 'compact' })).rejects.toMatchObject({
      code: 'PAGE_ACTION_FAILED',
      message: expect.stringContaining('不一致'),
    });
    expect(controller.overrides).toEqual(EMPTY_OVERRIDES);
  });

  it('applyDensity 同步内存配置、data-ui-density 和开关控件，并触发 resize 而不写网络', async () => {
    const attrs = new Map<string, string>();
    const root = {
      hasAttribute: (name: string) => attrs.has(name),
      setAttribute: (name: string, value: string) => {
        attrs.set(name, value);
      },
      removeAttribute: (name: string) => {
        attrs.delete(name);
      },
    };
    const input = { checked: false };
    const config = { compactMode: false };
    const resizeEvents: string[] = [];
    const fakeWindow = {
      siyuan: { isReady: true, config: { appearance: config } },
      dispatchEvent: (event: { type: string }) => {
        resizeEvents.push(event.type);
        return true;
      },
    };
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', {
      documentElement: root,
      querySelectorAll: () => [input],
    });

    applyDensity('compact');
    expect(attrs.get('data-ui-density')).toBe('compact');
    expect(config.compactMode).toBe(true);
    expect(input.checked).toBe(true);
    expect(resizeEvents).toEqual(['resize']);

    applyDensity('default');
    expect(attrs.has('data-ui-density')).toBe(false);
    expect(config.compactMode).toBe(false);
    expect(input.checked).toBe(false);
    expect(resizeEvents).toEqual(['resize', 'resize']);
  });
});
