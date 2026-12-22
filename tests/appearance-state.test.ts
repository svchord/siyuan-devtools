/** requested（override）与 observed（页面现状）分离：不缓存观察值，导航只回放显式 override。 */
import { describe, expect, it } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import { McpPage } from '../src/McpPage.ts';

function setup() {
  const applied: string[] = [];
  const state = { themeMode: 'light', uiDensity: 'default' };
  const page = {
    on() {
      return page;
    },
    off() {
      return page;
    },
    url: () => 'http://127.0.0.1:6806/stage/build/app/',
    title: async () => 'SiYuan',
    reload: async () => undefined,
    waitForFunction: async () => undefined,
    evaluate: async (fn: (...args: never[]) => unknown, arg?: unknown) => {
      const name = fn?.name;
      if (name === 'readAppearance') {
        return {
          frontend: 'app',
          themeMode: state.themeMode,
          uiDensity: state.uiDensity,
          url: 'http://127.0.0.1:6806/stage/build/app/',
          title: 'SiYuan',
          viewport: { width: 1280, height: 800, dpr: 1 },
        };
      }
      if (name === 'applyTheme') {
        applied.push(`theme:${String(arg)}`);
        state.themeMode = String(arg);
        return { ok: true };
      }
      if (name === 'applyDensity') {
        applied.push(`density:${String(arg)}`);
        state.uiDensity = String(arg);
        return { ok: true };
      }
      return undefined;
    },
  };
  const mcpPage = new McpPage({
    id: 1,
    page: page as unknown as Page,
    context: {} as BrowserContext,
    contextKey: '__default__',
    target: 'browser',
    electronMode: null,
    frontend: 'app',
    viewport: { width: 1280, height: 800 },
    device: null,
    deviceProfile: null,
    theme: null,
    density: null,
    allowInsecure: false,
  });
  return { mcpPage, applied, state };
}

const EMPTY_OVERRIDES = { viewport: null, theme: null, density: null, colorScheme: null, reducedMotion: null };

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
});
