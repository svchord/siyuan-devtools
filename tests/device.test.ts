/** 设备画像解析。 */
import { describe, expect, it } from 'vitest';
import { deviceNameFor, deviceProfile, MOBILE_DEVICE, resolveDeviceName } from '../src/config/device.ts';

describe('resolveDeviceName', () => {
  it('精确与大小写不敏感匹配', () => {
    expect(resolveDeviceName('iPhone 13')).toBe('iPhone 13');
    expect(resolveDeviceName('iphone 13')).toBe('iPhone 13');
    expect(resolveDeviceName('IPHONE 13')).toBe('iPhone 13');
  });

  it('未知设备返回 null', () => {
    expect(resolveDeviceName('Not A Device')).toBeNull();
    expect(resolveDeviceName('')).toBeNull();
  });
});

describe('deviceProfile', () => {
  it('iPhone 13 的关键参数', () => {
    const profile = deviceProfile('iPhone 13');
    expect(profile).toMatchObject({
      width: 390,
      height: 664,
      screenWidth: 390,
      screenHeight: 844,
      deviceScaleFactor: 3,
      mobile: true,
      hasTouch: true,
    });
    expect(profile.userAgent).toContain('iPhone');
  });

  it('未知设备报错，不静默退回桌面', () => {
    expect(() => deviceProfile('Not A Device')).toThrow('未知设备');
  });
});

describe('deviceNameFor', () => {
  it('显式 device 优先', () => {
    expect(deviceNameFor('desktop', 'Pixel 7')).toBe('Pixel 7');
    expect(deviceNameFor('mobile', 'Pixel 7')).toBe('Pixel 7');
  });

  it('mobile 默认 iPhone 13，desktop 不模拟', () => {
    expect(deviceNameFor('mobile')).toBe(MOBILE_DEVICE);
    expect(deviceNameFor('desktop')).toBeNull();
  });
});