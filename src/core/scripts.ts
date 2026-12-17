/**
 * 在思源页面里执行的浏览器端函数。
 *
 * 约束：每个导出的函数都会单独传给 `page.evaluate()` / `locator.evaluate()`，
 * 因此函数体内不能引用模块作用域里的其他变量或 helper——所有辅助逻辑必须写在
 * 函数自己的内部。
 */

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
  __sydRefs?: Map<string, Element>;
  __sydRefSelectors?: Map<string, string>;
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
  selector?: string | undefined;
  verbose?: boolean | undefined;
  maxElements?: number | undefined;
}

export interface SnapshotResult {
  text: string;
  count: number;
  truncated: boolean;
  error: string | null;
}

/**
 * 生成带稳定 uid 的紧凑 DOM 快照，并把 uid → 元素 / CSS 路径登记到页面里，
 * 供后续 click / fill / get_css_styles / evaluate_script 定位。
 *
 * 不往 DOM 上写属性，避免影响 CSS 选择器与样式测量。
 */
export function takeSnapshot(options: SnapshotOptions): SnapshotResult {
  const maxElements = options.maxElements && options.maxElements > 0 ? Math.floor(options.maxElements) : 300;
  const root = options.selector ? document.querySelector(options.selector) : document.body;
  if (!root) {
    return { text: '', count: 0, truncated: false, error: 'SELECTOR_NOT_FOUND' };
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

  const refs = new Map<string, Element>();
  const selectors = new Map<string, string>();
  const w = window as SiyuanWindow;
  w.__sydRefs = refs;
  w.__sydRefSelectors = selectors;

  const lines: string[] = [];
  let count = 0;
  let truncated = false;

  const emit = (el: Element): void => {
    if (count >= maxElements) {
      truncated = true;
      return;
    }
    count += 1;
    const uid = `e${count}`;
    refs.set(uid, el);
    selectors.set(uid, cssPath(el));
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
    if (!isVisible(node)) return;
    let matched = false;
    try {
      matched = node.matches(interesting);
    } catch {
      matched = false;
    }
    const includeRoot = isRoot && node !== document.body;
    if (matched && (node !== root || includeRoot)) emit(node);
    if (truncated) return;
    for (const child of Array.from(node.children)) {
      walk(child, false);
      if (truncated) return;
    }
  };

  walk(root, true);
  if (count >= maxElements && root.querySelectorAll('*').length > 0) {
    // 达到上限时保持 truncated 标记为 true；是否真的截断由后续遍历触发。
  }
  return { text: lines.join('\n'), count, truncated, error: null };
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
  box: { x: number; y: number; width: number; height: number; top: number; right: number; bottom: number; left: number } | null;
  visible: boolean;
  pseudo: Pseudo | null;
}

/** 读取单个元素的 computed / inline 样式、自定义属性与盒模型。 */
export function readElementStyles(el: Element, payload: StylePayload): ElementStyleResult {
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

  const style = getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  const visible =
    style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse' && rect.width > 0 && rect.height > 0;

  return {
    tag: el.tagName.toLowerCase(),
    id: el.getAttribute('id'),
    className: (el.getAttribute('class') ?? '').slice(0, 200),
    computed,
    inline,
    customProperties,
    missingCustomProperties,
    box: {
      x: round(rect.x),
      y: round(rect.y),
      width: round(rect.width),
      height: round(rect.height),
      top: round(rect.top),
      right: round(rect.right),
      bottom: round(rect.bottom),
      left: round(rect.left),
    },
    visible,
    pseudo: payload.pseudo,
  };
}

export interface WaitForPayload {
  texts: string[];
  visible: boolean;
}

/** 检查页面里是否出现任一文本；visible=true 时要求匹配元素可见。 */
export function textPresent(payload: WaitForPayload): { matched: string | null } {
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
      if (bodyText.includes(normalize(text))) return { matched: text };
    }
    return { matched: null };
  }
  const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const parent = node.parentElement;
    if (parent && isVisible(parent)) {
      const text = normalize(node.textContent ?? '');
      for (const needle of payload.texts) {
        if (text.includes(normalize(needle))) return { matched: needle };
      }
    }
    node = walker.nextNode();
  }
  return { matched: null };
}