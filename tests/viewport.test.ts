/** 视口参数：正数校验、上限与前端预设。 */
import { describe, expect, it } from 'vitest';
import { DESKTOP_VIEWPORT, MOBILE_VIEWPORT, parseViewport, validateViewport, viewportFor } from '../src/config/viewport.ts';

describe('parseViewport', () => {
  it('解析宽x高', () => {
    expect(parseViewport('390x844')).toEqual({ width: 390, height: 844 });
    expect(parseViewport(' 1280x720 ')).toEqual({ width: 1280, height: 720 });
  });

  it('拒绝零宽高与超上限', () => {
    expect(() => parseViewport('0x0')).toThrow('正整数');
    expect(() => parseViewport('390x0')).toThrow('正整数');
    expect(() => parseViewport('99999x99999')).toThrow('正整数');
    expect(() => parseViewport('10001x844')).toThrow('正整数');
    expect(parseViewport('10000x844')).toEqual({ width: 10000, height: 844 });
  });

  it('拒绝非数字/非法格式', () => {
    expect(() => parseViewport('abc')).toThrow('格式');
    expect(() => parseViewport('390x')).toThrow('格式');
    expect(() => parseViewport('390x844x2')).toThrow('格式');
  });
});

describe('validateViewport / viewportFor', () => {
  it('validateViewport 校验数字对象', () => {
    expect(validateViewport(800, 600)).toEqual({ width: 800, height: 600 });
    expect(() => validateViewport(0, 600)).toThrow('正整数');
    expect(() => validateViewport(1.5, 600)).toThrow('正整数');
  });

  it('桌面与移动端使用各自的预设', () => {
    expect(viewportFor('desktop')).toEqual(DESKTOP_VIEWPORT);
    expect(viewportFor('mobile')).toEqual(MOBILE_VIEWPORT);
  });
});