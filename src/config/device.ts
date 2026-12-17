/**
 * 设备画像：设备名 → dpr / UA / touch 等无法靠 resize 得到的参数。
 */
import { devices } from 'playwright-core';
import { UserError } from '../utils/errors.ts';
import type { Frontend } from './url.ts';

/** 移动端默认模拟的设备。 */
export const MOBILE_DEVICE = 'iPhone 13';

export interface DeviceProfile {
  width: number;
  height: number;
  screenWidth: number;
  screenHeight: number;
  deviceScaleFactor: number;
  mobile: boolean;
  hasTouch: boolean;
  userAgent: string;
}

/** 设备名（大小写不敏感）→ 标准名；找不到返回 null。 */
export function resolveDeviceName(name: string): string | null {
  const exact = Object.keys(devices).find((item) => item === name);
  if (exact) return exact;
  const lower = name.trim().toLowerCase();
  return Object.keys(devices).find((item) => item.toLowerCase() === lower) ?? null;
}

/** 取某台设备的参数；设备名不认识时报错。 */
export function deviceProfile(name: string): DeviceProfile {
  const resolved = resolveDeviceName(name);
  if (!resolved) {
    throw new UserError(`未知设备：${name}（可用 playwright-core 的 devices，如 "iPhone 13" / "Pixel 7"）`, 'UNKNOWN_DEVICE');
  }
  const device = devices[resolved]!;
  const screen = (device as { screen?: { width: number; height: number } }).screen;
  return {
    width: device.viewport.width,
    height: device.viewport.height,
    screenWidth: screen?.width ?? device.viewport.width,
    screenHeight: screen?.height ?? device.viewport.height,
    deviceScaleFactor: device.deviceScaleFactor,
    mobile: device.isMobile ?? false,
    hasTouch: device.hasTouch ?? false,
    userAgent: device.userAgent,
  };
}

/** 这台前端默认模拟哪台设备：显式 device > mobile 的默认设备 > 不模拟。 */
export function deviceNameFor(frontend: Frontend, device: string | null = null): string | null {
  if (device) return device;
  return frontend === 'mobile' ? MOBILE_DEVICE : null;
}