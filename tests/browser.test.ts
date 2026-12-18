/** 浏览器模式配置。 */
import { describe, expect, it } from 'vitest';
import { isBrowserHeaded } from '../src/config/browser.ts';

describe('isBrowserHeaded', () => {
  it('默认有头显示窗口', () => {
    expect(isBrowserHeaded({})).toBe(true);
    expect(isBrowserHeaded({ SIYUAN_DEVTOOLS_HEADED: '1' })).toBe(true);
  });

  it('0 / false / no / off 切回 headless', () => {
    for (const value of ['0', 'false', 'FALSE', ' no ', 'off']) {
      expect(isBrowserHeaded({ SIYUAN_DEVTOOLS_HEADED: value }), value).toBe(false);
    }
  });
});