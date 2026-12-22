/**
 * 浏览器端函数：每个导出函数都会单独传给 page.evaluate() / evaluateHandle()，
 * 函数体内不能引用模块作用域里的其他变量或 helper——所有辅助逻辑必须写在函数自己的内部。
 */

export interface DomPathStep {
  kind: 'child' | 'shadow';
  index?: number | undefined;
}

export interface ResolveDomPathsResult {
  elements: Array<Element | null>;
  selectors: Array<string | null>;
}

/**
 * 按 CDP DOM 树计算出的路径批量取回页面元素引用；同时给出可用于 CDP 伪元素查询的唯一 CSS 路径。
 * shadow DOM 内元素无法用主文档 querySelector 定位，selector 返回 null。
 */
export function resolveDomPaths(paths: DomPathStep[][]): ResolveDomPathsResult {
  const cssEscape = (value: string): string => {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
    return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
  };

  const cssPath = (el: Element): string | null => {
    const rootNode = el.getRootNode();
    if (typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot) return null;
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
    return parts.join(' > ') || 'body';
  };

  const resolve = (path: DomPathStep[]): Element | null => {
    let node: Node | null = document;
    for (const step of path) {
      if (!node) return null;
      if (step.kind === 'shadow') {
        node = (node as Element).shadowRoot ?? null;
      } else {
        const children: HTMLCollection | undefined = (node as ParentNode).children;
        node = children && step.index !== undefined ? (children[step.index] ?? null) : null;
      }
    }
    if (!node || node.nodeType !== 1) return null;
    return node as Element;
  };

  const elements: Array<Element | null> = [];
  const selectors: Array<string | null> = [];
  for (const path of paths) {
    const element = resolve(path);
    elements.push(element);
    selectors.push(element ? cssPath(element) : null);
  }
  return { elements, selectors };
}