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

/** 读取一批属性的 computed value（也可用于读取 -- 开头的自定义属性当前值）。 */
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
  /** 伪元素是否由 CSS content/display 生成；盒模型与最终可见性由 CDP 伪元素四边形补充。 */
  pseudoGenerated?: boolean;
}

/** 读取元素计算样式与盒模型；伪元素盒模型由调用方用 CDP DOM.getContentQuads 填充，不做手写布局估算。 */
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

  const hostStyle = getComputedStyle(el);
  const hostRect = el.getBoundingClientRect();
  const box: StyleBox = {
    x: round(hostRect.x),
    y: round(hostRect.y),
    width: round(Math.max(0, hostRect.width)),
    height: round(Math.max(0, hostRect.height)),
    top: round(hostRect.y),
    right: round(hostRect.right),
    bottom: round(hostRect.bottom),
    left: round(hostRect.x),
  };
  const hostVisible =
    hostStyle.display !== 'none' &&
    hostStyle.visibility !== 'hidden' &&
    hostStyle.visibility !== 'collapse' &&
    hostStyle.opacity !== '0' &&
    hostRect.width > 0 &&
    hostRect.height > 0;

  if (!pseudoArg) {
    return {
      tag: el.tagName.toLowerCase(),
      id: el.getAttribute('id'),
      className: (el.getAttribute('class') ?? '').slice(0, 200),
      computed,
      inline,
      customProperties,
      missingCustomProperties,
      box,
      visible: hostVisible,
      pseudo: null,
    };
  }

  const content = cs.content;
  const generated = content !== 'none' && content !== 'normal' && cs.display !== 'none';
  return {
    tag: el.tagName.toLowerCase(),
    id: el.getAttribute('id'),
    className: (el.getAttribute('class') ?? '').slice(0, 200),
    computed,
    inline,
    customProperties,
    missingCustomProperties,
    box: null,
    visible: false,
    pseudo: payload.pseudo,
    pseudoGenerated: generated,
  };
}
