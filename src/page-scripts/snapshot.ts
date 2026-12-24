/**
 * 浏览器端函数：每个导出函数都会单独传给 page.evaluate() / locator.evaluate()，
 * 函数体内不能引用模块作用域里的其他变量或 helper——所有辅助逻辑必须写在函数自己的内部。
 */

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
  /** 与 elements 对齐的 CSS 路径；shadow DOM 内元素为 null。 */
  selectors: Array<string | null>;
}

/** 生成紧凑 DOM 快照并给命中元素分配 uid（`${snapshotId}_${序号}`），输出思源业务属性。 */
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

  const cssPath = (el: Element): string | null => {
    if (typeof ShadowRoot !== 'undefined' && el.getRootNode() instanceof ShadowRoot) return null;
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

  // 裸 [data-type] 会命中大量内联格式 span；只取块级 Node* 或带 data-node-id 的块。
  const baseInteresting =
    'a[href],button,input,select,textarea,summary,label,h1,h2,h3,h4,h5,h6,[role],[contenteditable="true"],[tabindex],[data-node-id],[data-type^="Node"],[data-menu-id],[aria-label],img[alt],.b3-button,.b3-menu__item,.dock__item,.b3-list-item,.b3-tab-bar-item,.protyle-toolbar__item,.b3-chip';
  const interesting = options.verbose
    ? `${baseInteresting},p,pre,code,blockquote,caption,figure,figcaption,article,section`
    : baseInteresting;

  const elements: Element[] = [];
  const selectors: Array<string | null> = [];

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
    const attrs: string[] = [];
    const blockId = el.getAttribute('data-node-id');
    const dataType = el.getAttribute('data-type');
    const dataSubtype = el.getAttribute('data-subtype');
    if (blockId) attrs.push(`blockId=${JSON.stringify(blockId)}`);
    if (dataType) attrs.push(`dataType=${JSON.stringify(dataType)}`);
    if (dataSubtype) attrs.push(`dataSubtype=${JSON.stringify(dataSubtype)}`);
    const flags: string[] = [];
    const input = el as HTMLInputElement;
    if (el.hasAttribute('disabled') || input.disabled === true) flags.push('disabled');
    if (input.checked === true) flags.push('checked');
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) flags.push(`expanded=${expanded}`);
    const attrText = attrs.length ? ` ${attrs.join(' ')}` : '';
    const suffix = flags.length ? ` (${flags.join(', ')})` : '';
    lines.push(`- ${role}${name ? ` "${name}"` : ''} [uid=${uid}]${attrText}${suffix}`);
  };

  const skipTags = new Set(['script', 'style', 'noscript', 'template']);
  const walk = (node: Element): void => {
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
    if (matched && isVisible(node) && node !== document.body) emit(node);
    if (truncated) return;
    for (const child of Array.from(node.children)) {
      walk(child);
      if (truncated) return;
    }
    if (node.shadowRoot) {
      for (const child of Array.from(node.shadowRoot.children)) {
        walk(child);
        if (truncated) return;
      }
    }
  };

  walk(root);
  return { text: lines.join('\n'), count, truncated, error: null, elements, selectors };
}
