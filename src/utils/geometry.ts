/** 盒模型几何换算。 */
export interface StyleBox {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  right: number;
  bottom: number;
  left: number;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 将 CDP 返回的四边形合并为与 getBoundingClientRect 同构的轴对齐包围盒。 */
export function boxFromQuads(quads: number[][]): StyleBox | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const quad of quads) {
    if (quad.length < 8 || quad.length % 2 !== 0 || quad.some((value) => !Number.isFinite(value))) continue;
    for (let index = 0; index < quad.length; index += 2) {
      const x = quad[index]!;
      const y = quad[index + 1]!;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
    return null;
  }
  const x = round(minX);
  const y = round(minY);
  const right = round(maxX);
  const bottom = round(maxY);
  return {
    x,
    y,
    width: round(Math.max(0, maxX - minX)),
    height: round(Math.max(0, maxY - minY)),
    top: y,
    right,
    bottom,
    left: x,
  };
}