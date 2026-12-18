import { describe, expect, it } from 'vitest';
import { boxFromQuads } from '../src/utils/geometry.ts';

describe('boxFromQuads', () => {
  it('空结果返回 null', () => {
    expect(boxFromQuads([])).toBeNull();
  });

  it('将旋转四边形转换为轴对齐包围盒', () => {
    expect(boxFromQuads([[10, 20, 30, 10, 40, 30, 20, 40]])).toEqual({
      x: 10,
      y: 10,
      width: 30,
      height: 30,
      top: 10,
      right: 40,
      bottom: 40,
      left: 10,
    });
  });

  it('合并多个四边形并保留两位小数', () => {
    expect(
      boxFromQuads([
        [0, 0, 10, 0, 10, 10, 0, 10],
        [20.123, 5.555, 30.126, 5.555, 30.126, 15.555, 20.123, 15.555],
      ])
    ).toEqual({
      x: 0,
      y: 0,
      width: 30.13,
      height: 15.56,
      top: 0,
      right: 30.13,
      bottom: 15.56,
      left: 0,
    });
  });

  it('忽略无效四边形与坐标', () => {
    expect(boxFromQuads([[1, 2, 3]])).toBeNull();
    expect(boxFromQuads([[Number.NaN, 0, 0, 0, 1, 1, 0, 1]])).toBeNull();
  });
});