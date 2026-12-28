/** new_page 的目标（electron/browser）与 frontend 推导。 */
import { describe, expect, it } from 'vitest';
import { parseDefaultTarget, resolveTargetChoice } from '../src/config/target.ts';

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('default target', () => {
  it('未配置时默认为 electron', () => {
    expect(parseDefaultTarget({})).toBe('electron');
    expect(parseDefaultTarget({ SIYUAN_DEVTOOLS_TARGET: '  ' })).toBe('electron');
  });

  it('配置 browser 时默认切换为浏览器', () => {
    expect(parseDefaultTarget({ SIYUAN_DEVTOOLS_TARGET: 'browser' })).toBe('browser');
  });

  it('非法默认目标立即报错', () => {
    expect(() => parseDefaultTarget({ SIYUAN_DEVTOOLS_TARGET: 'webkit' })).toThrow('SIYUAN_DEVTOOLS_TARGET');
  });
});

describe('resolveTargetChoice', () => {
  it('不传参数默认 electron + app', () => {
    expect(resolveTargetChoice({ env: {} })).toEqual({ target: 'electron', frontend: 'app' });
  });

  it('环境默认 browser 时，不传前端走 browser + desktop', () => {
    expect(resolveTargetChoice({ env: { SIYUAN_DEVTOOLS_TARGET: 'browser' } })).toEqual({
      target: 'browser',
      frontend: 'desktop',
    });
  });

  it('显式 desktop/mobile 前端自动走 browser，即使默认目标是 electron', () => {
    expect(resolveTargetChoice({ frontend: 'desktop', env: {} })).toEqual({
      target: 'browser',
      frontend: 'desktop',
    });
    expect(resolveTargetChoice({ frontend: 'mobile', env: {} })).toEqual({
      target: 'browser',
      frontend: 'mobile',
    });
  });

  it('frontend=app 跟随默认目标', () => {
    expect(resolveTargetChoice({ frontend: 'app', env: {} })).toEqual({ target: 'electron', frontend: 'app' });
    expect(resolveTargetChoice({ frontend: 'app', env: { SIYUAN_DEVTOOLS_TARGET: 'browser' } })).toEqual({
      target: 'browser',
      frontend: 'app',
    });
  });

  it('显式 target=electron 只接受 app', () => {
    expect(resolveTargetChoice({ target: 'electron', env: { SIYUAN_DEVTOOLS_TARGET: 'browser' } })).toEqual({
      target: 'electron',
      frontend: 'app',
    });
    expect(errorCode(() => resolveTargetChoice({ target: 'electron', frontend: 'desktop', env: {} }))).toBe('INVALID_ARGUMENT');
    expect(errorCode(() => resolveTargetChoice({ target: 'electron', frontend: 'mobile', env: {} }))).toBe('INVALID_ARGUMENT');
  });

  it('显式 target=browser 默认 desktop，也允许 app', () => {
    expect(resolveTargetChoice({ target: 'browser', env: {} })).toEqual({ target: 'browser', frontend: 'desktop' });
    expect(resolveTargetChoice({ target: 'browser', frontend: 'app', env: {} })).toEqual({
      target: 'browser',
      frontend: 'app',
    });
    expect(resolveTargetChoice({ target: 'browser', frontend: 'mobile', env: {} })).toEqual({
      target: 'browser',
      frontend: 'mobile',
    });
  });

  it('未知 target / frontend 报结构化错误', () => {
    // @ts-expect-error 故意传入 schema 外的 target 枚举验证运行时拒绝
    expect(() => resolveTargetChoice({ target: 'safari', env: {} })).toThrow('未知 target');
    // @ts-expect-error 故意传入 schema 外的前端枚举验证运行时拒绝
    expect(() => resolveTargetChoice({ frontend: 'tablet', env: {} })).toThrow('未知前端');
  });
});