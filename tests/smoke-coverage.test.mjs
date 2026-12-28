/**
 * 冒烟覆盖汇总与旧版 Chrome MP4 例外的纯逻辑回归：
 * 只豁免经严格验证的 screencast_start/stop，绝不伪报成功或吞掉其它未调用工具。
 * 工具清单取自契约快照，工具总数守卫由 tests/tool-metadata.test.ts 单点负责。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { summarizeToolCoverage, validateUnsupportedScreencast } from '../scripts/smoke_scenarios/context.mjs';

const SIYUAN_ONLY = ['launch_client', 'sandbox_start', 'sandbox_stop'];
const RECORDING_TOOLS = ['screencast_start', 'screencast_stop'];

const registered = JSON.parse(
  readFileSync(new URL('./__snapshots__/mcp-tools-list.json', import.meta.url), 'utf8')
).map((t) => t.name);
const fixtureTools = registered.filter((name) => !SIYUAN_ONLY.includes(name));
const nonRecordingTools = fixtureTools.filter((name) => !RECORDING_TOOLS.includes(name));

const legacy = validateUnsupportedScreencast(134, 'SCREENCAST_UNSUPPORTED');

describe('旧版 Chrome MP4 unsupported 判定', () => {
  it('仅 0 < major < 135 且 SCREENCAST_UNSUPPORTED 才返回 legacy 标记', () => {
    expect(legacy).toEqual({ chromeMajor: 134, code: 'SCREENCAST_UNSUPPORTED' });
    expect(validateUnsupportedScreencast(120, 'SCREENCAST_UNSUPPORTED')).toEqual({
      chromeMajor: 120,
      code: 'SCREENCAST_UNSUPPORTED',
    });
  });

  it('现代/未知版本或旧版本其它错误码必须拒绝，且非 unsupported 报错保留真实错误码', () => {
    for (const badMajor of [135, 159, 0, -1, NaN, 120.5]) {
      expect(() => validateUnsupportedScreencast(badMajor, 'SCREENCAST_UNSUPPORTED')).toThrow();
    }

    // 现代版本遇到真正的 CDP_TIMEOUT 等错误：消息指向实际错误码，而不是误称浏览器版本不支持
    let modernTimeoutError;
    try {
      validateUnsupportedScreencast(159, 'CDP_TIMEOUT');
    } catch (err) {
      modernTimeoutError = err;
    }
    expect(modernTimeoutError).toBeInstanceOf(Error);
    expect(modernTimeoutError.message).toContain('CDP_TIMEOUT');
    expect(modernTimeoutError.message).not.toContain('应支持原生 MP4');

    expect(() => validateUnsupportedScreencast(120, 'TARGET_CLOSED')).toThrowError(/TARGET_CLOSED/);
    expect(() => validateUnsupportedScreencast(120, undefined)).toThrow();
  });
});

describe('summarizeToolCoverage 覆盖汇总', () => {
  it('默认严格模式：录屏工具未调用即 missing；即使带 legacy 标记，已调用过的不计 unsupported', () => {
    const allCalled = new Set(fixtureTools);
    const ok = summarizeToolCoverage(registered, allCalled, { fixtureOnly: true });
    expect([...ok.applicable].sort()).toEqual([...fixtureTools].sort());
    expect(ok.missing).toEqual([]);
    expect(ok.unsupported).toEqual([]);

    const missingSc = summarizeToolCoverage(registered, new Set(nonRecordingTools), { fixtureOnly: true });
    expect(missingSc.applicable).toEqual(fixtureTools);
    expect([...missingSc.missing].sort()).toEqual([...RECORDING_TOOLS].sort());
    expect(missingSc.unsupported).toEqual([]);

    const legacyWithCalled = summarizeToolCoverage(registered, allCalled, {
      fixtureOnly: true,
      unsupportedScreencast: legacy,
    });
    expect([...legacyWithCalled.applicable].sort()).toEqual([...fixtureTools].sort());
    expect(legacyWithCalled.missing).toEqual([]);
    expect(legacyWithCalled.unsupported).toEqual([]);
  });

  it('已验证的旧版只豁免两个录屏工具并单列原因，不伪报成功、不吞掉其它 missing', () => {
    const res = summarizeToolCoverage(registered, new Set(nonRecordingTools), {
      fixtureOnly: true,
      unsupportedScreencast: legacy,
    });
    expect([...res.applicable].sort()).toEqual([...nonRecordingTools].sort());
    expect(res.missing).toEqual([]);
    expect(res.unsupported.map((u) => u.name).sort()).toEqual([...RECORDING_TOOLS].sort());
    for (const item of res.unsupported) {
      expect(item.chromeMajor).toBe(legacy.chromeMajor);
      expect(item.code).toBe('SCREENCAST_UNSUPPORTED');
      expect(item.reason).toContain('SCREENCAST_UNSUPPORTED');
    }

    // 明确漏掉 get_render_frame：它必须是唯一 missing，不能被旧版标记吞掉
    const withoutFrame = new Set(nonRecordingTools);
    withoutFrame.delete('get_render_frame');
    const alsoMissing = summarizeToolCoverage(registered, withoutFrame, {
      fixtureOnly: true,
      unsupportedScreencast: legacy,
    });
    expect(alsoMissing.missing).toEqual(['get_render_frame']);
    expect([...alsoMissing.applicable].sort()).toEqual([...nonRecordingTools].sort());
    expect(alsoMissing.unsupported.map((u) => u.name).sort()).toEqual([...RECORDING_TOOLS].sort());
  });

  it('汇总入口也会拒绝伪造的 legacy 标记，防止随意给 ctx 打标跳过错误', () => {
    const called = new Set(nonRecordingTools);
    for (const forged of [
      { chromeMajor: 159, code: 'SCREENCAST_UNSUPPORTED' },
      { chromeMajor: 0, code: 'SCREENCAST_UNSUPPORTED' },
      { chromeMajor: 134, code: 'CDP_TIMEOUT' },
      {},
    ]) {
      expect(() =>
        summarizeToolCoverage(registered, called, { fixtureOnly: true, unsupportedScreencast: forged })
      ).toThrow();
    }
  });

  it('fixtureOnly 与全量模式差异：仅 fixtureOnly 排除 launch_client / sandbox_*', () => {
    const calledWithoutSiyuan = new Set(fixtureTools);
    const fixtureRes = summarizeToolCoverage(registered, calledWithoutSiyuan, { fixtureOnly: true });
    expect([...fixtureRes.applicable].sort()).toEqual([...fixtureTools].sort());
    expect(fixtureRes.missing).toEqual([]);
    expect(fixtureRes.unsupported).toEqual([]);

    const fullRes = summarizeToolCoverage(registered, calledWithoutSiyuan, { fixtureOnly: false });
    expect([...fullRes.applicable].sort()).toEqual([...registered].sort());
    expect([...fullRes.missing].sort()).toEqual([...SIYUAN_ONLY].sort());
    expect(fullRes.unsupported).toEqual([]);
  });
});
