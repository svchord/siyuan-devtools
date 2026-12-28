/**
 * 页面外观控制：分离调用方显式请求的 override（requested）与页面现读状态（observed）。
 * 负责 baseline 懒捕获、整组替换、应用后校验、失败回滚与导航后的 override 回放。
 */
import type { Page } from 'playwright-core';
import type { Frontend } from '../../config/url.ts';
import { parseViewport, type Viewport } from '../../config/viewport.ts';
import {
  applyDensity,
  applyTheme,
  readAppearance,
  type Density,
  type ThemeMode,
} from '../../page-scripts/index.ts';
import type { EmulationOverrides, OperationOptions } from '../../types.ts';
import type { EmulateArgs } from '../../tools/schemas/inspection.ts';
import { UserError, describeError } from '../../utils/errors.ts';
import { isRecord } from '../../utils/util.ts';

export interface ObservedAppearance {
  frontend: string | null;
  themeMode: string | null;
  uiDensity: string | null;
  compactMode?: boolean | null;
  mode?: number | null;
  url: string;
  title: string;
  viewport: { width: number; height: number; dpr: number };
}

interface Baseline {
  viewport: Viewport;
  theme: ThemeMode | null;
  density: Density | null;
}

export interface AppearanceControllerOptions {
  page: Page;
  frontend: Frontend;
  initialViewport: Viewport;
  /** 应用视口并落定（由 McpPage 提供，内部会更新 viewport 缓存）。 */
  applyViewport: (viewport: Viewport) => Promise<Viewport>;
  settle: () => Promise<void>;
  /** 每次现读外观后把有效视口回报给 McpPage 缓存。 */
  onViewportObserved?: (viewport: Viewport) => void;
  /** 设置 CPU 节流倍率（由 McpPage 桥接到 PageDriver 的常驻 CDP）。 */
  setCpuThrottlingRate?: (rate: number) => Promise<void>;
}

const EMPTY_OVERRIDES: EmulationOverrides = {
  viewport: null,
  theme: null,
  density: null,
  colorScheme: null,
  reducedMotion: null,
  cpuThrottlingRate: null,
};

function hasAnyOverride(overrides: EmulationOverrides): boolean {
  return (
    overrides.viewport !== null ||
    overrides.theme !== null ||
    overrides.density !== null ||
    overrides.colorScheme !== null ||
    overrides.reducedMotion !== null ||
    overrides.cpuThrottlingRate !== null
  );
}

export function parseAppearanceTheme(value: string | null): ThemeMode | null {
  return value === 'light' || value === 'dark' ? value : null;
}

export function parseAppearanceDensity(value: string | null): Density | null {
  if (value === 'compact') return 'compact';
  if (value === 'default' || value === null) return 'default';
  return null;
}

/** 交叉校验 data-theme-mode 与内存 appearance.mode（0=light,1=dark）；不一致时返回 null。 */
export function observedThemeOf(appearance: Pick<ObservedAppearance, 'themeMode' | 'mode'>): ThemeMode | null {
  const attrTheme = parseAppearanceTheme(appearance.themeMode);
  if (typeof appearance.mode === 'number') {
    const configTheme = appearance.mode === 1 ? 'dark' : appearance.mode === 0 ? 'light' : null;
    if (configTheme && attrTheme && configTheme !== attrTheme) return null;
    return attrTheme ?? configTheme;
  }
  return attrTheme;
}

/** 交叉校验 data-ui-density 与内存 appearance.compactMode；不一致时返回 null。 */
export function observedDensityOf(
  appearance: Pick<ObservedAppearance, 'uiDensity' | 'compactMode'>
): Density | null {
  const attrDensity = parseAppearanceDensity(appearance.uiDensity);
  if (typeof appearance.compactMode === 'boolean') {
    const configDensity: Density = appearance.compactMode ? 'compact' : 'default';
    if (attrDensity !== configDensity) return null;
    return configDensity;
  }
  return attrDensity;
}

/** 提取现读有效视口：原始宽高均为有限数且取整后为正才返回，否则返回 null。 */
function observedViewportOf(appearance: Pick<ObservedAppearance, 'viewport'> | null): Viewport | null {
  const rawWidth = appearance?.viewport?.width;
  const rawHeight = appearance?.viewport?.height;
  if (typeof rawWidth !== 'number' || !Number.isFinite(rawWidth)) return null;
  if (typeof rawHeight !== 'number' || !Number.isFinite(rawHeight)) return null;
  const width = Math.round(rawWidth);
  const height = Math.round(rawHeight);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

export class AppearanceController {
  readonly #page: Page;
  readonly #frontend: Frontend;
  readonly #applyViewport: (viewport: Viewport) => Promise<Viewport>;
  readonly #settle: () => Promise<void>;
  readonly #onViewportObserved: ((viewport: Viewport) => void) | undefined;
  readonly #setCpuThrottlingRate: ((rate: number) => Promise<void>) | undefined;
  #overrides: EmulationOverrides;
  #baseline: Baseline | null = null;

  constructor(options: AppearanceControllerOptions) {
    this.#page = options.page;
    this.#frontend = options.frontend;
    this.#applyViewport = options.applyViewport;
    this.#settle = options.settle;
    this.#onViewportObserved = options.onViewportObserved;
    this.#setCpuThrottlingRate = options.setCpuThrottlingRate;
    this.#overrides = { ...EMPTY_OVERRIDES };
    this.#initialViewport = options.initialViewport;
  }

  readonly #initialViewport: Viewport;

  get overrides(): EmulationOverrides {
    return { ...this.#overrides };
  }

  get frontend(): Frontend {
    return this.#frontend;
  }

  /** 现读页面外观与视口；读取失败返回 null。 */
  async observe(): Promise<ObservedAppearance | null> {
    try {
      const raw = (await this.#page.evaluate(readAppearance)) as ObservedAppearance;
      if (isRecord(raw)) {
        const viewport = observedViewportOf(raw);
        if (viewport) this.#onViewportObserved?.(viewport);
      }
      return raw;
    } catch {
      return null;
    }
  }

  /** 首次 override 前记录页面现状（viewport / theme / density），整组替换清除时回退到它。 */
  async ensureBaseline(): Promise<void> {
    if (this.#baseline) return;
    let viewport: Viewport = { ...this.#initialViewport };
    let theme: ThemeMode | null = null;
    let density: Density | null = null;
    try {
      const appearance = await this.#page.evaluate(readAppearance);
      const observedViewport = observedViewportOf(appearance);
      if (observedViewport) viewport = observedViewport;
      theme = observedThemeOf(appearance);
      density = observedDensityOf(appearance);
    } catch {
      // 读不到现状时退回构造时的目标视口与默认外观。
    }
    this.#baseline = { viewport, theme, density };
  }

  async applyInitial(theme: ThemeMode | null, density: Density | null): Promise<void> {
    // 只记录调用方显式给出的 override；null 表示“不覆盖”，不再把读到的现状写回状态。
    if (theme === null && density === null) return;
    const next = {
      ...this.#overrides,
      theme: theme ?? this.#overrides.theme,
      density: density ?? this.#overrides.density,
    };
    try {
      await this.#applyAppearance(next);
      this.#overrides = next;
    } catch (cause) {
      return this.#rollback(next, cause);
    }
  }

  /** 重新应用已请求的外观 override（导航后调用；没有 override 就什么都不做）。 */
  reapplyOverrides(): Promise<void> {
    return this.#applyAppearance(this.#overrides);
  }

  async #applyAppearance({ theme, density, cpuThrottlingRate }: EmulationOverrides): Promise<void> {
    if (!theme && !density && cpuThrottlingRate === null) return;
    await this.ensureBaseline();
    if (theme) await this.#applyTheme(theme);
    if (density) await this.#applyDensity(density);
    if (cpuThrottlingRate !== null && cpuThrottlingRate > 1) {
      await this.#applyCpuRate(cpuThrottlingRate);
    }
    await this.#settle();
  }

  async emulate(
    args: EmulateArgs,
    options: OperationOptions = {}
  ): Promise<{ changes: string[]; appearance: ObservedAppearance; overrides: EmulationOverrides }> {
    options.signal?.throwIfAborted();
    if (this.#frontend === 'mobile' && args.density === 'compact') {
      throw new UserError('移动端没有紧凑模式，无法设置 density=compact', 'INVALID_ARGUMENT');
    }
    if (
      args.cpuThrottlingRate !== undefined &&
      (!Number.isFinite(args.cpuThrottlingRate) || args.cpuThrottlingRate < 1)
    ) {
      throw new UserError(`cpuThrottlingRate 必须是 >=1 的有限数：${String(args.cpuThrottlingRate)}`, 'INVALID_ARGUMENT');
    }
    const previous = this.#overrides;
    // 整组替换：没传的字段 = 清除该 override，回退到首次 override 前的页面现状。1 与省略等价（不限制 CPU）。
    const next: EmulationOverrides = {
      viewport: args.viewport === undefined ? null : parseViewport(args.viewport),
      theme: args.theme ?? null,
      density: args.density ?? null,
      colorScheme: args.colorScheme ?? null,
      reducedMotion: args.reducedMotion ?? null,
      cpuThrottlingRate: args.cpuThrottlingRate !== undefined && args.cpuThrottlingRate > 1 ? args.cpuThrottlingRate : null,
    };
    const needsBaseline = hasAnyOverride(next) || hasAnyOverride(previous);
    // 校验阶段要以 baseline 为期望值（空 override 也要对账），所以无论是否需要应用都先捕获。
    await this.ensureBaseline();
    const changes: string[] = [];
    try {
      let targetViewport: Viewport | null = null;
      if (needsBaseline) {
        targetViewport = await this.#applyTarget(next, previous, changes);
        await this.#settle();
      }
      options.signal?.throwIfAborted();
      const appearance = await this.observe();
      if (!appearance) {
        throw new UserError('无法读取页面外观状态', 'PAGE_ACTION_FAILED');
      }
      const problems: string[] = [];
      if (targetViewport) {
        const observedViewport = observedViewportOf(appearance);
        if (!observedViewport) {
          problems.push(`viewport 期望 ${targetViewport.width}x${targetViewport.height}，实际无法读取`);
        } else if (observedViewport.width !== targetViewport.width || observedViewport.height !== targetViewport.height) {
          problems.push(
            `viewport 期望 ${targetViewport.width}x${targetViewport.height}，实际 ${observedViewport.width}x${observedViewport.height}`
          );
        }
      }
      const expectedTheme = next.theme ?? this.#baseline?.theme ?? null;
      const observedTheme = observedThemeOf(appearance);
      if (expectedTheme !== null && observedTheme !== expectedTheme) {
        problems.push(`theme 期望 ${expectedTheme}，实际 ${observedTheme ?? '(未设置或属性与配置不一致)'}`);
      }
      const expectedDensity = next.density ?? this.#baseline?.density ?? 'default';
      const observedDensity = observedDensityOf(appearance);
      if (observedDensity === null) {
        problems.push(`density 的 data-ui-density 与 appearance.compactMode 不一致`);
      }
      const effectiveDensity = observedDensity ?? 'default';
      if (observedDensity !== null && effectiveDensity !== expectedDensity) {
        problems.push(`density 期望 ${expectedDensity}，实际 ${effectiveDensity}`);
      }
      if (problems.length > 0) {
        throw new UserError(`外观校验失败：${problems.join('；')}`, 'PAGE_ACTION_FAILED');
      }
      this.#overrides = next;
      return { changes, appearance, overrides: { ...next } };
    } catch (cause) {
      return this.#rollback(next, cause);
    }
  }

  /** new_page 也可能复用桌面窗口。应用失败后恢复上次成功的设置。 */
  async #rollback(attempted: EmulationOverrides, cause: unknown): Promise<never> {
    try {
      await this.#applyTarget(this.#overrides, attempted, []);
      await this.#settle();
    } catch (error) {
      if (cause instanceof UserError) {
        throw new UserError(`${cause.message}；回滚到之前外观失败：${describeError(error)}`, cause.code);
      }
    }
    throw cause;
  }

  /** 把 target 这组 override 应用到页面（视口按现读实际尺寸对账，其余相对 current 状态）；返回本轮管理的视口目标或 null。 */
  async #applyTarget(
    target: EmulationOverrides,
    current: EmulationOverrides,
    changes: string[]
  ): Promise<Viewport | null> {
    const baseline = this.#baseline;
    if (!baseline) return null;
    // 只在本次有 viewport 请求或正在清除旧 viewport override 时管理视口，避免改主题等操作重置用户 resize 的尺寸。
    let targetViewport: Viewport | null = null;
    if (target.viewport !== null || current.viewport !== null) {
      targetViewport = target.viewport ?? baseline.viewport;
      const haveViewport = observedViewportOf(await this.observe());
      if (
        !haveViewport ||
        haveViewport.width !== targetViewport.width ||
        haveViewport.height !== targetViewport.height
      ) {
        await this.#applyViewport(targetViewport);
        changes.push('viewport');
      }
    }

    const wantColorScheme = target.colorScheme;
    const wantReducedMotion = target.reducedMotion;
    if (wantColorScheme !== current.colorScheme || wantReducedMotion !== current.reducedMotion) {
      await this.#page.emulateMedia({
        colorScheme: wantColorScheme,
        reducedMotion: wantReducedMotion,
      });
      changes.push('media');
    }

    const wantTheme = target.theme ?? baseline.theme ?? 'light';
    const haveTheme = current.theme ?? baseline.theme ?? 'light';
    if (wantTheme !== haveTheme) {
      await this.#applyTheme(wantTheme);
      changes.push('theme');
    }

    const wantDensity = target.density ?? baseline.density ?? 'default';
    const haveDensity = current.density ?? baseline.density ?? 'default';
    if (wantDensity !== haveDensity) {
      await this.#applyDensity(wantDensity);
      changes.push('density');
    }

    const wantCpu = target.cpuThrottlingRate;
    const haveCpu = current.cpuThrottlingRate;
    if (wantCpu !== null) {
      if (haveCpu === null || wantCpu !== haveCpu) {
        await this.#applyCpuRate(wantCpu);
        changes.push('cpuThrottlingRate');
      }
    } else if (haveCpu !== null && haveCpu !== 1) {
      await this.#applyCpuRate(1);
      changes.push('cpuThrottlingRate');
    }
    return targetViewport;
  }

  async #applyCpuRate(rate: number): Promise<void> {
    if (!this.#setCpuThrottlingRate) {
      throw new UserError('当前页面未接入 CPU 节流驱动', 'PAGE_ACTION_FAILED');
    }
    try {
      await this.#setCpuThrottlingRate(rate);
    } catch (cause) {
      if (cause instanceof UserError) throw cause;
      throw new UserError(`CPU 节流设置失败（rate=${rate}）：${describeError(cause)}`, 'PAGE_ACTION_FAILED');
    }
  }

  async #applyTheme(theme: ThemeMode): Promise<void> {
    const result = await this.#page.evaluate(applyTheme, theme);
    if (!isRecord(result)) {
      throw new UserError('主题切换返回了意外结果', 'PAGE_ACTION_FAILED');
    }
    if (result.ok === false) {
      const failures = Array.isArray(result.failures) ? result.failures.join('；') : '';
      throw new UserError(`切换主题失败：${failures || '主题样式表未加载'}`, 'PAGE_ACTION_FAILED');
    }
  }

  async #applyDensity(density: Density): Promise<void> {
    await this.#page.evaluate(applyDensity, density);
  }
}
