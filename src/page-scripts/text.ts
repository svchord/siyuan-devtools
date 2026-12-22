/**
 * 浏览器端函数：每个导出函数都会单独传给 page.evaluate() / locator.evaluate()，
 * 函数体内不能引用模块作用域里的其他变量或 helper——所有辅助逻辑必须写在函数自己的内部。
 */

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
