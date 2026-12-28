/**
 * 冒烟覆盖汇总与旧版 Chrome MP4 例外的纯逻辑回归：
 * 只豁免经严格验证的 screencast_start/stop，绝不伪报成功或吞掉其它未调用工具。
 */
import { describe, expect, it } from 'vitest';
import { summarizeToolCoverage, validateUnsupportedScreencast } from '../scripts/smoke_scenarios/context.mjs';

const GENERIC_36 = Array.from({ length: 36 }, (_, i) => `tool_${i}`);
const SIYUAN_ONLY = ['launch_client', 'sandbox_start', 'sandbox_stop'];
const REGISTERED_41 = [...GENERIC_36, 'screencast_start', 'screencast_stop', ...SIYUAN_ONLY];

describe('旧版 Chrome MP4 unsupported 判定', () => {
  it('仅 0 < major < 135 且 SCREENCAST_UNSUPPORTED 才返回 legacy 标记', () => {
    expect(validateUnsupportedScreencast(120, 'SCREENCAST_UNSUPPORTED')).toEqual({
      chromeMajor: 120,
      code: 'SCREENCAST_UNSUPPORTED',
    });
    expect(validateUnsupportedScreencast(134, 'SCREENCAST_UNSUPPORTED').chromeMajor).toBe(134);
  });

  it('现代/未知版本或旧版本其它错误码必须拒绝', () => {
    for (const badMajor of [135, 159, 0, -1, NaN, 120.5]) {
      expect(() => validateUnsupportedScreencast(badMajor, 'SCREENCAST_UNSUPPORTED')).toThrow();
    }
    expect(() => validateUnsupportedScreencast(120, 'TARGET_CLOSED')).toThrow();
    expect(() => validateUnsupportedScreencast(120, undefined)).toThrow();
  });
});

describe('summarizeToolCoverage 覆盖汇总', () => {
  const fixtureApplicable38 = [...GENERIC_36, 'screencast_start', 'screencast_stop'];

  it('默认严格模式：现代/未声明 legacy 时 screencast_start/stop 必须在成功调用列表中', () => {
    const allCalled = new Set(fixtureApplicable38);
    const ok = summarizeToolCoverage(REGISTERED_41, allCalled, { fixtureOnly: true });
    expect(ok.applicable).toHaveLength(38);
    expect(ok.missing).toEqual([]);
    expect(ok.unsupported).toEqual([]);

    const missingSc = new Set(GENERIC_36);
    const modernMissing = summarizeToolCoverage(REGISTERED_41, missingSc, { fixtureOnly: true });
    expect(modernMissing.missing).toEqual(['screencast_start', 'screencast_stop']);
    expect(modernMissing.unsupported).toEqual([]);

    // 即使已验证 legacy，若工具其实成功调用过，也不把它们报成 unsupported
    const legacyWithCalled = summarizeToolCoverage(REGISTERED_41, allCalled, {
      fixtureOnly: true,
      unsupportedScreencast: { chromeMajor: 120, code: 'SCREENCAST_UNSUPPORTED' },
    });
    expect(legacyWithCalled.missing).toEqual([]);
    expect(legacyWithCalled.unsupported).toEqual([]);
  });

  it('已验证的旧版只豁免两个录屏工具并单列原因，不伪报成功、不吞掉其它 missing', () => {
    const called36 = new Set(GENERIC_36);
    const res = summarizeToolCoverage(REGISTERED_41, called36, {
      fixtureOnly: true,
      unsupportedScreencast: { chromeMajor: 120, code: 'SCREENCAST_UNSUPPORTED' },
    });
    expect(res.applicable).toHaveLength(36);
    expect(res.applicable).not.toContain('screencast_start');
    expect(res.applicable).not.toContain('screencast_stop');
    expect(res.missing).toEqual([]);
    expect(res.unsupported.map((u) => u.name)).toEqual(['screencast_start', 'screencast_stop']);
    for (const item of res.unsupported) {
      expect(item.chromeMajor).toBe(120);
      expect(item.code).toBe('SCREENCAST_UNSUPPORTED');
      expect(item.reason).toBeTruthy();
    }

    // 其它工具仍缺失时必须照常进入 missing
    const alsoMissing = summarizeToolCoverage(REGISTERED_41, new Set(GENERIC_36.slice(1)), {
      fixtureOnly: true,
      unsupportedScreencast: { chromeMajor: 120, code: 'SCREENCAST_UNSUPPORTED' },
    });
    expect(alsoMissing.missing).toEqual([GENERIC_36[0]]);
    expect(alsoMissing.unsupported).toHaveLength(2);
  });

  it('汇总入口也会拒绝伪造的 legacy 标记，防止随意给 ctx 打标跳过错误', () => {
    const called36 = new Set(GENERIC_36);
    for (const forged of [
      { chromeMajor: 159, code: 'SCREENCAST_UNSUPPORTED' },
      { chromeMajor: 0, code: 'SCREENCAST_UNSUPPORTED' },
      { chromeMajor: 120, code: 'CDP_TIMEOUT' },
      {},
    ]) {
      expect(() =>
        summarizeToolCoverage(REGISTERED_41, called36, { fixtureOnly: true, unsupportedScreencast: forged })
      ).toThrow();
    }
  });

  it('fixtureOnly 与全量模式的三工具差异：仅 fixtureOnly 排除 launch_client / sandbox_*', () => {
    const calledWithoutSiyuan = new Set(fixtureApplicable38);
    const fixtureRes = summarizeToolCoverage(REGISTERED_41, calledWithoutSiyuan, { fixtureOnly: true });
    expect(fixtureRes.applicable).toHaveLength(38);
    expect(fixtureRes.missing).toEqual([]);

    const fullRes = summarizeToolCoverage(REGISTERED_41, calledWithoutSiyuan, { fixtureOnly: false });
    expect(fullRes.applicable).toHaveLength(41);
    expect([...fullRes.missing].sort()).toEqual([...SIYUAN_ONLY].sort());
  });
});
