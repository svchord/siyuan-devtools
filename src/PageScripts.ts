/**
 * 在思源页面里执行的浏览器端函数。
 *
 * 约束：每个导出的函数都会单独传给 `page.evaluate()` / `locator.evaluate()`，
 * 因此函数体内不能引用模块作用域里的其他变量或 helper——所有辅助逻辑必须写在
 * 函数自己的内部。
 */

import type { StyleBox } from './utils/geometry.ts';

export type ThemeMode = 'light' | 'dark';
export type Density = 'default' | 'compact';
export type Pseudo = 'before' | 'after';

interface SiyuanWindow extends Window {
  siyuan?: {
    isReady?: boolean;
    config?: {
      appearance?: {
        themeDark?: string;
        themeLight?: string;
      };
    };
  };
}

/** 思源前端是否已经完成启动。 */
export function ready(): boolean {
  const w = window as SiyuanWindow;
  return Boolean(w.siyuan?.isReady === true && document.documentElement.getAttribute('data-frontend'));
}

/** 等待字体、有限动画/过渡与双 rAF 落定；无限动画跳过，所有等待带超时兜底。 */
export async function settle(): Promise<boolean> {
  const rAF = (): Promise<void> =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  try {
    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready, new Promise((resolve) => setTimeout(resolve, 1500))]);
    }
  } catch {
    // ignore
  }
  try {
    const animations = typeof document.getAnimations === 'function' ? document.getAnimations() : [];
    const finite = animations.filter((animation) => {
      try {
        const timing = animation.effect ? animation.effect.getComputedTiming() : null;
        return !timing || timing.iterations !== Infinity;
      } catch {
        return false;
      }
    });
    if (finite.length) {
      await Promise.race([
        Promise.all(finite.map((animation) => Promise.resolve(animation.finished).catch(() => true))),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
  } catch {
    // ignore
  }
  await rAF();
  return true;
}

/**
 * 切换明暗主题：改 `data-theme-mode` 并换主题样式表（克隆新 link 等 load 后再摘旧表）。
 */
export async function applyTheme(
  mode: ThemeMode
): Promise<{ ok: true; mode: ThemeMode; changed: boolean; defaultTheme: string; customTheme: string | null }> {
  const root = document.documentElement;
  const before = getComputedStyle(document.body).backgroundColor;
  root.setAttribute('data-theme-mode', mode);
  const defaultTheme = mode === 'dark' ? 'midnight' : 'daylight';
  const siyuan = (window as SiyuanWindow).siyuan;
  if (!siyuan) {
    return { ok: true, mode, changed: false, defaultTheme, customTheme: null };
  }
  const appearance = siyuan.config?.appearance ?? {};
  const customTheme = mode === 'dark' ? appearance.themeDark : appearance.themeLight;
  const themePath = /\/appearance\/themes\/[^/]+\//;
  const swap = (id: string, theme: string): Promise<boolean> =>
    new Promise((resolve) => {
      const old = document.getElementById(id);
      if (!old) {
        resolve(false);
        return;
      }
      const href = old.getAttribute('href') ?? '';
      const next = href.replace(themePath, `/appearance/themes/${theme}/`);
      if (next === href) {
        resolve(false);
        return;
      }
      const link = old.cloneNode(false) as HTMLLinkElement;
      link.setAttribute('href', next);
      if (!old.parentNode) {
        resolve(false);
        return;
      }
      old.parentNode.insertBefore(link, old);
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onLoad = (): void => finish(true);
      const onError = (): void => finish(false);
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        link.removeEventListener('load', onLoad);
        link.removeEventListener('error', onError);
        if (ok) old.remove();
        else link.remove();
        resolve(ok);
      };
      timer = setTimeout(() => finish(true), 1500);
      link.addEventListener('load', onLoad, { once: true });
      link.addEventListener('error', onError, { once: true });
    });

  await swap('themeDefaultStyle', defaultTheme);
  if (customTheme && customTheme !== defaultTheme) await swap('themeStyle', customTheme);
  else document.getElementById('themeStyle')?.remove();
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const after = getComputedStyle(document.body).backgroundColor;
  return { ok: true, mode, changed: before !== after, defaultTheme, customTheme: customTheme ?? null };
}

/** 设置/清除思源 UI 密度属性。 */
export function applyDensity(density: Density): { ok: true; density: Density } {
  const root = document.documentElement;
  if (density === 'compact') root.setAttribute('data-ui-density', 'compact');
  else root.removeAttribute('data-ui-density');
  return { ok: true, density };
}

/** 读取当前页面的基础外观与视口信息。 */
export function readAppearance(): {
  frontend: string | null;
  themeMode: string | null;
  uiDensity: string | null;
  url: string;
  title: string;
  viewport: { width: number; height: number; dpr: number };
} {
  const root = document.documentElement;
  return {
    frontend: root.getAttribute('data-frontend'),
    themeMode: root.getAttribute('data-theme-mode'),
    uiDensity: root.getAttribute('data-ui-density'),
    url: location.href,
    title: document.title,
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
  };
}

export interface SnapshotOptions {
  /** 快照代次：uid 形如 `${snapshotId}_${序号}`，不同快照的 uid 不重叠。 */
  snapshotId?: number | undefined;
  selector?: string | undefined;
  verbose?: boolean | undefined;
  maxElements?: number | undefined;
}

export interface SnapshotResult {
  text: string;
  count: number;
  truncated: boolean;
  error: string | null;
  /** 与文本行一一对应的元素引用；只在页面内短暂存在，由 Node 侧 SnapshotStore 持有。 */
  elements: Element[];
  /** 与 elements 对齐的快照时 CSS 路径（仅用于 CDP 伪元素几何等必须走选择器的路径）。 */
  selectors: string[];
}

/**
 * 生成紧凑 DOM 快照并给命中元素分配 uid（`${snapshotId}_${序号}`）。
 * 元素引用与 CSS 路径随返回值交给 Node 侧 SnapshotStore 持有，页面里不留下任何全局引用表。
 *
 * 不往 DOM 上写属性，避免影响 CSS 选择器与样式测量。
 */
export function takeSnapshot(options: SnapshotOptions): SnapshotResult {
  const snapshotId = options.snapshotId ?? 1;
  const maxElements = options.maxElements && options.maxElements > 0 ? Math.floor(options.maxElements) : 300;
  const root = options.selector ? document.querySelector(options.selector) : document.body;
  if (!root) {
    return { text: '', count: 0, truncated: false, error: 'SELECTOR_NOT_FOUND', elements: [], selectors: [] };
  }

  const cssEscape = (value: string): string => {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
    return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
  };

  const cssPath = (el: Element): string => {
    if (el === document.documentElement) return 'html';
    const id = el.getAttribute('id');
    if (id) {
      const sel = `#${cssEscape(id)}`;
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch {
        // fall through
      }
    }
    const parts: string[] = [];
    let node: Element | null = el;
    while (node && node !== document.documentElement) {
      const tag = node.tagName.toLowerCase();
      if (tag === 'body') {
        parts.unshift('body');
        break;
      }
      const parent: Element | null = node.parentElement;
      if (!parent) break;
      const current: Element = node;
      const siblings: Element[] = Array.from(parent.children).filter((child: Element) => child.tagName === current.tagName);
      const index = siblings.indexOf(current) + 1;
      parts.unshift(`${tag}:nth-of-type(${index})`);
      node = parent;
    }
    const insideBody = parts.includes('body') || node === document.documentElement;
    if (!insideBody) parts.unshift('body');
    const path = parts.join(' > ');
    return path || 'body';
  };

  const roleFor = (el: Element): string => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'img') return 'img';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'header') return 'banner';
    if (tag === 'footer') return 'contentinfo';
    if (tag === 'aside') return 'complementary';
    if (tag === 'dialog') return 'dialog';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'li') return 'listitem';
    if (tag === 'table') return 'table';
    if (tag === 'tr') return 'row';
    if (tag === 'td' || tag === 'th') return 'cell';
    if (tag === 'form') return 'form';
    if (el.getAttribute('contenteditable') === 'true') return 'textbox';
    if (tag === 'input') {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      return 'textbox';
    }
    return tag;
  };

  const nameFor = (el: Element): string => {
    const pick = (value: string | null): string => (value ?? '').replace(/\s+/g, ' ').trim();
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') {
        const value = pick(el.getAttribute('value'));
        if (value) return value.slice(0, 100);
      }
    }
    if (tag === 'select') {
      const text = pick((el as HTMLSelectElement).selectedOptions[0]?.textContent ?? '');
      if (text) return text.slice(0, 100);
    }
    const aria = pick(el.getAttribute('aria-label'));
    if (aria) return aria.slice(0, 100);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const label = labelledBy
        .split(/\s+/)
        .map((id) => pick(document.getElementById(id)?.textContent ?? ''))
        .filter(Boolean)
        .join(' ');
      if (label) return label.slice(0, 100);
    }
    const placeholder = pick(el.getAttribute('placeholder'));
    if (placeholder) return placeholder.slice(0, 100);
    const alt = pick(el.getAttribute('alt'));
    if (alt) return alt.slice(0, 100);
    const title = pick(el.getAttribute('title'));
    if (title) return title.slice(0, 100);
    if (tag === 'input') {
      const id = el.getAttribute('id');
      if (id) {
        const label = document.querySelector(`label[for="${cssEscape(id)}"]`);
        const text = pick(label?.textContent ?? '');
        if (text) return text.slice(0, 100);
      }
    }
    const text = pick((el as HTMLElement).innerText || el.textContent || '');
    return text.slice(0, 100);
  };

  const isVisible = (el: Element): boolean => {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const baseInteresting =
    'a[href],button,input,select,textarea,summary,label,h1,h2,h3,h4,h5,h6,[role],[contenteditable="true"],[tabindex],[data-type],[data-menu-id],[aria-label],img[alt],.b3-button,.b3-menu__item,.dock__item,.b3-list-item,.b3-tab-bar-item,.protyle-toolbar__item,.b3-chip';
  const interesting = options.verbose
    ? `${baseInteresting},p,pre,code,blockquote,caption,figure,figcaption,article,section`
    : baseInteresting;

  const elements: Element[] = [];
  const selectors: string[] = [];

  const lines: string[] = [];
  let count = 0;
  let truncated = false;

  const emit = (el: Element): void => {
    if (count >= maxElements) {
      truncated = true;
      return;
    }
    count += 1;
    const uid = `${snapshotId}_${count}`;
    elements.push(el);
    selectors.push(cssPath(el));
    const role = roleFor(el);
    const name = nameFor(el);
    const flags: string[] = [];
    const input = el as HTMLInputElement;
    if (el.hasAttribute('disabled') || input.disabled === true) flags.push('disabled');
    if (input.checked === true) flags.push('checked');
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) flags.push(`expanded=${expanded}`);
    const suffix = flags.length ? ` (${flags.join(', ')})` : '';
    lines.push(`- ${role}${name ? ` "${name}"` : ''} [uid=${uid}]${suffix}`);
  };

  const skipTags = new Set(['script', 'style', 'noscript', 'template']);
  const walk = (node: Element, isRoot: boolean): void => {
    if (truncated) return;
    if (skipTags.has(node.tagName.toLowerCase())) return;
    const style = getComputedStyle(node);
    // 零尺寸容器（例如高度为 0、内部子元素 position:fixed 的弹窗包装层）仍可能有可见子树，不能据此剪枝。
    if (style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden') return;
    let matched = false;
    try {
      matched = node.matches(interesting);
    } catch {
      matched = false;
    }
    const includeRoot = isRoot && node !== document.body;
    if (matched && isVisible(node) && (node !== root || includeRoot)) emit(node);
    if (truncated) return;
    for (const child of Array.from(node.children)) {
      walk(child, false);
      if (truncated) return;
    }
  };

  walk(root, true);
  return { text: lines.join('\n'), count, truncated, error: null, elements, selectors };
}

export interface StylePayload {
  computedProperties: string[];
  customProperties: string[];
  pseudo: Pseudo | null;
}

export interface ElementStyleResult {
  tag: string;
  id: string | null;
  className: string;
  computed: Record<string, string>;
  inline: Record<string, string>;
  customProperties: Record<string, string>;
  missingCustomProperties: string[];
  box: StyleBox | null;
  visible: boolean;
  pseudo: Pseudo | null;
}

export interface ElementStyleMeasurement extends ElementStyleResult {
  /** 宿主盒模型；仅用于判断 CDP 是否把伪元素盒模型错误地回退成了宿主。 */
  hostBox?: StyleBox | null;
  /** 宿主 opacity；用于判断伪元素是否被宿主整体隐藏。 */
  hostOpacity?: string;
  /** 伪元素 content 是否为 none/normal（未生成）；未生成时绝不返回盒模型。 */
  pseudoGenerated?: boolean;
}

/** 读取元素样式；pseudo 指定时 computed/custom 取伪元素，inline 始终取宿主，box/visible 由调用方用 CDP 伪元素几何覆盖。 */
export function readElementStyles(el: Element, payload: StylePayload): ElementStyleMeasurement {
  const round = (n: number): number => Math.round(n * 100) / 100;
  const pseudoArg = payload.pseudo ? (`::${payload.pseudo}` as '::before' | '::after') : null;
  const cs = getComputedStyle(el, pseudoArg);
  const computed: Record<string, string> = {};
  for (const prop of payload.computedProperties) computed[prop] = cs.getPropertyValue(prop);

  const inline: Record<string, string> = {};
  const inlineStyle = (el as HTMLElement).style;
  if (inlineStyle) {
    for (let i = 0; i < inlineStyle.length; i += 1) {
      const prop = inlineStyle[i];
      if (prop) inline[prop] = inlineStyle.getPropertyValue(prop);
    }
  }

  const customProperties: Record<string, string> = {};
  const missingCustomProperties: string[] = [];
  for (const prop of payload.customProperties) {
    const value = cs.getPropertyValue(prop).trim();
    if (value) customProperties[prop] = value;
    else missingCustomProperties.push(prop);
  }

  const roundBox = (x: number, y: number, width: number, height: number): StyleBox => {
    const left = round(x);
    const top = round(y);
    const right = round(x + width);
    const bottom = round(y + height);
    return { x: left, y: top, width: round(Math.max(0, width)), height: round(Math.max(0, height)), top, right, bottom, left };
  };

  const hostStyle = getComputedStyle(el);
  const hostRect = el.getBoundingClientRect();
  const hostBox = roundBox(hostRect.x, hostRect.y, hostRect.width, hostRect.height);

  let box: StyleBox | null = null;
  let visible = false;
  let pseudoGenerated: boolean | undefined;
  if (!pseudoArg) {
    box = hostBox;
    visible =
      hostStyle.display !== 'none' &&
      hostStyle.visibility !== 'hidden' &&
      hostStyle.visibility !== 'collapse' &&
      hostRect.width > 0 &&
      hostRect.height > 0;
  } else {
    const content = cs.content;
    const generated = content !== 'none' && content !== 'normal';
    pseudoGenerated = generated;
    if (generated && cs.display !== 'none') {
      const px = (value: string | null | undefined): number | null => {
        if (!value) return null;
        const trimmed = value.trim();
        if (trimmed === '' || trimmed === 'auto' || trimmed === 'none' || trimmed === 'normal') return null;
        const parsed = Number.parseFloat(trimmed);
        return Number.isFinite(parsed) ? parsed : null;
      };
      const padLeft = px(cs.paddingLeft) ?? 0;
      const padRight = px(cs.paddingRight) ?? 0;
      const padTop = px(cs.paddingTop) ?? 0;
      const padBottom = px(cs.paddingBottom) ?? 0;
      const borderLeft = px(cs.borderLeftWidth) ?? 0;
      const borderRight = px(cs.borderRightWidth) ?? 0;
      const borderTop = px(cs.borderTopWidth) ?? 0;
      const borderBottom = px(cs.borderBottomWidth) ?? 0;
      const rawWidth = px(cs.width);
      const rawHeight = px(cs.height);
      if (rawWidth !== null && rawHeight !== null) {
        const borderBox = cs.boxSizing === 'border-box';
        const width = borderBox ? rawWidth : rawWidth + padLeft + padRight + borderLeft + borderRight;
        const height = borderBox ? rawHeight : rawHeight + padTop + padBottom + borderTop + borderBottom;
        const position = cs.position;
        const hostBorderLeft = px(hostStyle.borderLeftWidth) ?? 0;
        const hostBorderTop = px(hostStyle.borderTopWidth) ?? 0;
        const hostPadLeft = px(hostStyle.paddingLeft) ?? 0;
        const hostPadTop = px(hostStyle.paddingTop) ?? 0;
        let cbLeft = 0;
        let cbTop = 0;
        let cbWidth = typeof window === 'undefined' ? 0 : window.innerWidth;
        let cbHeight = typeof window === 'undefined' ? 0 : window.innerHeight;
        const hasExtraContainingBlock = (style: CSSStyleDeclaration): boolean =>
          style.transform !== 'none' ||
          style.perspective !== 'none' ||
          style.filter !== 'none' ||
          /(layout|paint|strict|content)/.test(style.contain ?? '') ||
          /(transform|perspective|filter)/.test(style.willChange ?? '');
        if (position === 'absolute' || position === 'fixed') {
          let ancestor: Element | null = el;
          while (ancestor) {
            const ancestorStyle = ancestor === el ? hostStyle : getComputedStyle(ancestor);
            const establishes =
              position === 'absolute'
                ? ancestorStyle.position !== 'static' || hasExtraContainingBlock(ancestorStyle)
                : hasExtraContainingBlock(ancestorStyle);
            if (establishes) {
              const rect = ancestor.getBoundingClientRect();
              const bl = px(ancestorStyle.borderLeftWidth) ?? 0;
              const br = px(ancestorStyle.borderRightWidth) ?? 0;
              const bt = px(ancestorStyle.borderTopWidth) ?? 0;
              const bb = px(ancestorStyle.borderBottomWidth) ?? 0;
              cbLeft = rect.left + bl;
              cbTop = rect.top + bt;
              cbWidth = Math.max(0, rect.width - bl - br);
              cbHeight = Math.max(0, rect.height - bt - bb);
              break;
            }
            ancestor = ancestor.parentElement;
          }
        }
        const left = px(cs.left);
        const right = px(cs.right);
        const top = px(cs.top);
        const bottom = px(cs.bottom);
        const marginLeft = px(cs.marginLeft) ?? 0;
        const marginRight = px(cs.marginRight) ?? 0;
        const marginTop = px(cs.marginTop) ?? 0;
        const marginBottom = px(cs.marginBottom) ?? 0;
        let x: number;
        let y: number;
        if (position === 'absolute' || position === 'fixed') {
          x = left !== null
            ? cbLeft + left + marginLeft
            : right !== null
              ? cbLeft + cbWidth - right - marginRight - width
              : hostRect.left + hostBorderLeft + hostPadLeft + marginLeft;
          y = top !== null
            ? cbTop + top + marginTop
            : bottom !== null
              ? cbTop + cbHeight - bottom - marginBottom - height
              : hostRect.top + hostBorderTop + hostPadTop + marginTop;
        } else {
          const relativeX = position === 'relative' || position === 'sticky' ? left ?? 0 : 0;
          const relativeY = position === 'relative' || position === 'sticky' ? top ?? 0 : 0;
          x = hostRect.left + hostBorderLeft + hostPadLeft + marginLeft + relativeX;
          y = hostRect.top + hostBorderTop + hostPadTop + marginTop + relativeY;
        }
        let corners: Array<[number, number]> = [
          [x, y],
          [x + width, y],
          [x + width, y + height],
          [x, y + height],
        ];
        const translateRaw = (cs as CSSStyleDeclaration & { translate?: string }).translate;
        if (translateRaw && translateRaw !== 'none') {
          const tokens = translateRaw.trim().split(/\s+/);
          const readTranslate = (token: string | undefined, basis: number): number => {
            if (!token) return 0;
            const value = Number.parseFloat(token);
            if (!Number.isFinite(value)) return 0;
            return token.endsWith('%') ? (value / 100) * basis : value;
          };
          const tx = readTranslate(tokens[0], width);
          const ty = readTranslate(tokens[1], height);
          corners = corners.map(([pxValue, pyValue]) => [pxValue + tx, pyValue + ty] as [number, number]);
        }
        const transform = cs.transform;
        if (transform && transform !== 'none') {
          const matrixMatch = /^matrix(3d)?\(([^)]+)\)$/.exec(transform.trim());
          if (matrixMatch) {
            const values = matrixMatch[2]!.split(',').map((value) => Number.parseFloat(value.trim()));
            if (values.every((value) => Number.isFinite(value))) {
              const a = values[0]!;
              const b = values[1]!;
              const c = matrixMatch[1] ? values[4]! : values[2]!;
              const d = matrixMatch[1] ? values[5]! : values[3]!;
              const e = matrixMatch[1] ? values[12]! : values[4]!;
              const f = matrixMatch[1] ? values[13]! : values[5]!;
              const originTokens = (cs.transformOrigin || '50% 50%').trim().split(/\s+/);
              const originValue = (token: string | undefined, basis: number): number => {
                if (!token) return basis / 2;
                const value = Number.parseFloat(token);
                if (!Number.isFinite(value)) return basis / 2;
                return token.endsWith('%') ? (value / 100) * basis : value;
              };
              const originX = x + originValue(originTokens[0], width);
              const originY = y + originValue(originTokens[1], height);
              corners = corners.map(([pxValue, pyValue]) => {
                const dx = pxValue - originX;
                const dy = pyValue - originY;
                return [originX + a * dx + c * dy + e, originY + b * dx + d * dy + f] as [number, number];
              });
            }
          }
        }
        const xs = corners.map(([value]) => value);
        const ys = corners.map(([, value]) => value);
        const minX = Math.min(...xs);
        const minY = Math.min(...ys);
        box = roundBox(minX, minY, Math.max(0, Math.max(...xs) - minX), Math.max(0, Math.max(...ys) - minY));
      }
    }
    visible =
      generated &&
      box !== null &&
      box.width > 0 &&
      box.height > 0 &&
      cs.display !== 'none' &&
      cs.visibility !== 'hidden' &&
      cs.visibility !== 'collapse' &&
      cs.opacity !== '0' &&
      hostStyle.opacity !== '0';
  }

  return {
    tag: el.tagName.toLowerCase(),
    id: el.getAttribute('id'),
    className: (el.getAttribute('class') ?? '').slice(0, 200),
    computed,
    inline,
    customProperties,
    missingCustomProperties,
    box,
    visible,
    pseudo: payload.pseudo,
    hostBox,
    hostOpacity: hostStyle.opacity,
    ...(pseudoGenerated === undefined ? {} : { pseudoGenerated }),
  };
}

export interface WaitForPayload {
  texts: string[];
  visible: boolean;
}

/** 检查页面里是否出现任一文本；命中时返回命中的原始文本，未命中返回 null（供 waitForFunction 判断真值）。 */
export function textPresent(payload: WaitForPayload): string | null {
  const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim();
  const isVisible = (el: Element): boolean => {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  if (!payload.visible) {
    const bodyText = normalize(document.body?.innerText ?? '');
    for (const text of payload.texts) {
      const needle = normalize(text);
      if (needle !== '' && bodyText.includes(needle)) return text;
    }
    return null;
  }
  const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const parent = node.parentElement;
    if (parent && isVisible(parent)) {
      const text = normalize(node.textContent ?? '');
      for (const needle of payload.texts) {
        const normalizedNeedle = normalize(needle);
        if (normalizedNeedle !== '' && text.includes(normalizedNeedle)) return needle;
      }
    }
    node = walker.nextNode();
  }
  return null;
}
