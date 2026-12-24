/**
 * 浏览器端函数：每个导出函数都会单独传给 page.evaluate() / locator.evaluate()，
 * 函数体内不能引用模块作用域里的其他变量或 helper——所有辅助逻辑必须写在函数自己的内部。
 */

import type { Density, SiyuanWindow, ThemeMode } from './types.ts';

/**
 * 切换明暗主题：改 `data-theme-mode` 并换主题样式表（克隆新 link 等 load 后再摘旧表）。
 */
export async function applyTheme(
  mode: ThemeMode
): Promise<{
  ok: boolean;
  mode: ThemeMode;
  changed: boolean;
  defaultTheme: string;
  customTheme: string | null;
  failures: string[];
}> {
  const root = document.documentElement;
  const before = getComputedStyle(document.body).backgroundColor;
  const defaultTheme = mode === 'dark' ? 'midnight' : 'daylight';
  const siyuan = (window as SiyuanWindow).siyuan;
  if (!siyuan) {
    // 非思源页面没有主题样式表/appearance 配置可切换，只改主题属性（与原有行为一致）。
    root.setAttribute('data-theme-mode', mode);
    return { ok: true, mode, changed: false, defaultTheme, customTheme: null, failures: [] };
  }
  const appearance = siyuan.config?.appearance ?? {};
  const customTheme = mode === 'dark' ? appearance.themeDark : appearance.themeLight;
  const themePath = /\/appearance\/themes\/[^/]+\//;
  const failures: string[] = [];
  const swap = (id: string, theme: string, createIfMissing = false): Promise<boolean> =>
    new Promise((resolve) => {
      const old = document.getElementById(id);
      let href = old?.getAttribute('href') ?? '';
      let base = old;
      if (!old) {
        if (!createIfMissing) {
          failures.push(`缺少样式表 #${id}`);
          resolve(false);
          return;
        }
        // 自定义主题样式表在切回默认主题时被移除，再切回自定义主题需要重建 link。
        const defaultLink = document.getElementById('themeDefaultStyle');
        const defaultHref = defaultLink?.getAttribute('href') ?? '';
        if (!themePath.test(defaultHref)) {
          failures.push(`无法从 #themeDefaultStyle 推导自定义主题样式表地址`);
          resolve(false);
          return;
        }
        href = defaultHref;
        base = defaultLink;
      }
      const next = href.replace(themePath, `/appearance/themes/${theme}/`);
      if (!themePath.test(href)) {
        failures.push(`#${id} 的 href 不是思源主题样式表：${href}`);
        resolve(false);
        return;
      }
      if (old && next === href) {
        resolve(true);
        return;
      }
      if (!base?.parentNode) {
        failures.push(`#${id} 不在文档中，无法切换样式表`);
        resolve(false);
        return;
      }
      const link = old
        ? (old.cloneNode(false) as HTMLLinkElement)
        : (() => {
            const created = document.createElement('link');
            created.id = id;
            created.rel = 'stylesheet';
            created.type = 'text/css';
            return created;
          })();
      link.setAttribute('href', next);
      if (old) base.parentNode.insertBefore(link, old);
      else base.parentNode.insertBefore(link, base.nextSibling);
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onLoad = (): void => finish(true);
      const onError = (): void => finish(false, '加载失败');
      const finish = (ok: boolean, reason = '加载超时'): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        link.removeEventListener('load', onLoad);
        link.removeEventListener('error', onError);
        if (ok) {
          if (old) old.remove();
        } else {
          link.remove();
          failures.push(`#${id} 切换到主题 ${theme} ${reason}`);
        }
        resolve(ok);
      };
      timer = setTimeout(() => finish(false), 1500);
      link.addEventListener('load', onLoad, { once: true });
      link.addEventListener('error', onError, { once: true });
    });

  const defaultOk = await swap('themeDefaultStyle', defaultTheme);
  if (customTheme && customTheme !== defaultTheme) {
    await swap('themeStyle', customTheme, true);
  } else {
    document.getElementById('themeStyle')?.remove();
  }
  if (defaultOk && failures.length === 0) {
    root.setAttribute('data-theme-mode', mode);
    // 只更新内存中的配置镜像供交叉校验，不发 HTTP patch，避免把临时模拟写进工作区配置。
    if (siyuan.config?.appearance) siyuan.config.appearance.mode = mode === 'dark' ? 1 : 0;
  }
  await new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      resolve();
      return;
    }
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
  const after = getComputedStyle(document.body).backgroundColor;
  return {
    ok: defaultOk && failures.length === 0,
    mode,
    changed: before !== after,
    defaultTheme,
    customTheme: customTheme ?? null,
    failures,
  };
}

/** 设置/清除思源 UI 密度：同步内存态 appearance.compactMode、data-ui-density 与紧凑开关控件，不写回内核配置。 */
export function applyDensity(density: Density): { ok: true; density: Density } {
  const root = document.documentElement;
  const enabled = density === 'compact';
  const changed = root.hasAttribute('data-ui-density') !== enabled;
  if (enabled) root.setAttribute('data-ui-density', 'compact');
  else root.removeAttribute('data-ui-density');
  const siyuan = (window as SiyuanWindow).siyuan;
  // 只在配置原本就有 compactMode 字段时同步内存镜像（老版本无该字段时不自造字段，避免自证）。
  if (siyuan?.config?.appearance && 'compactMode' in siyuan.config.appearance) {
    siyuan.config.appearance.compactMode = enabled;
  }
  document.querySelectorAll<HTMLInputElement>('input[id="compactMode"]').forEach((input) => {
    input.checked = enabled;
  });
  if (changed && siyuan?.isReady) window.dispatchEvent(new Event('resize'));
  return { ok: true, density };
}

/** 读取当前页面的基础外观与视口信息（同时返回 DOM 属性与内存配置值供独立交叉校验）。 */
export function readAppearance(): {
  frontend: string | null;
  themeMode: string | null;
  uiDensity: string | null;
  compactMode: boolean | null;
  mode: number | null;
  url: string;
  title: string;
  viewport: { width: number; height: number; dpr: number };
} {
  const root = document.documentElement;
  const appearance = (window as SiyuanWindow).siyuan?.config?.appearance;
  return {
    frontend: root.getAttribute('data-frontend'),
    themeMode: root.getAttribute('data-theme-mode'),
    uiDensity: root.getAttribute('data-ui-density'),
    compactMode: typeof appearance?.compactMode === 'boolean' ? appearance.compactMode : null,
    mode: typeof appearance?.mode === 'number' ? appearance.mode : null,
    url: location.href,
    title: document.title,
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
  };
}
