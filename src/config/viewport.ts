/** 视口参数：唯一解析/校验入口。 */
import { UserError } from '../utils/errors.ts';
import type { Frontend } from './url.ts';

/** CSS 像素尺寸。 */
export interface Viewport {
  width: number;
  height: number;
}

/** 桌面缺省：够放思源停靠栏、编辑器和侧栏。 */
export const DESKTOP_VIEWPORT: Viewport = { width: 1600, height: 1000 };

/** 移动端缺省（CSS 视口尺寸）。 */
export const MOBILE_VIEWPORT: Viewport = { width: 390, height: 844 };

/** 上限：超过它 Chrome 的视口不可预期。 */
const MAX_DIMENSION = 10_000;

/** 前端对应的标准视口。 */
export function viewportFor(frontend: Frontend): Viewport {
  return frontend === 'mobile' ? { ...MOBILE_VIEWPORT } : { ...DESKTOP_VIEWPORT };
}

/** 解析 `宽x高`。 */
export function parseViewport(raw: string): Viewport {
  const text = raw.trim();
  const match = /^(\d+)x(\d+)$/.exec(text);
  if (!match) throw new UserError(`viewport 格式应为 宽x高，如 390x844：${raw}`, 'INVALID_VIEWPORT');
  const width = Number(match[1]);
  const height = Number(match[2]);
  const valid = (value: number): boolean => Number.isSafeInteger(value) && value > 0 && value <= MAX_DIMENSION;
  if (!valid(width) || !valid(height)) {
    throw new UserError(`viewport 宽高必须是 1–${MAX_DIMENSION} 的正整数，如 390x844：${raw}`, 'INVALID_VIEWPORT');
  }
  return { width, height };
}

/** 把宽高对象校验成 Viewport。 */
export function validateViewport(width: number, height: number): Viewport {
  const valid = (value: number): boolean => Number.isSafeInteger(value) && value > 0 && value <= MAX_DIMENSION;
  if (!valid(width) || !valid(height)) {
    throw new UserError(`viewport 宽高必须是 1–${MAX_DIMENSION} 的正整数：${width}x${height}`, 'INVALID_VIEWPORT');
  }
  return { width, height };
}