/**
 * 浏览器端函数：每个导出函数都会单独传给 page.evaluate() / locator.evaluate()，
 * 函数体内不能引用模块作用域里的其他变量或 helper——所有辅助逻辑必须写在函数自己的内部。
 */

import type { StyleBox } from '../utils/geometry.ts';
import type { Pseudo } from './types.ts';

export interface StylePayload {
  computedProperties: string[];
  customProperties: string[];
  pseudo: Pseudo | null;
}

export interface ComputedPropertiesPayload {
  properties: string[];
  pseudo: Pseudo | null;
}

/** 读取一批属性的 computed value；用于解析匹配规则里 var() 等声明最终落在元素上的值。 */
export function readComputedProperties(el: Element, payload: ComputedPropertiesPayload): Record<string, string> {
  const pseudoArg = payload.pseudo ? (`::${payload.pseudo}` as '::before' | '::after') : null;
  const cs = getComputedStyle(el, pseudoArg);
  const result: Record<string, string> = {};
  for (const prop of payload.properties) {
    const value = cs.getPropertyValue(prop).trim();
    if (value) result[prop] = value;
  }
  return result;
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
