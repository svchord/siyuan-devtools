/** 工具元数据与 schema 契约：41 工具、12 个新工具名称/concurrency/blockedByDialog/严格嵌套目标与条件参数。 */
import { EventEmitter } from 'node:events';
import type { BrowserContext, Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { McpPage } from '../src/McpPage.ts';
import { ALL_TOOLS } from '../src/tools/tools.ts';
import { emulateSchema } from '../src/tools/emulation.ts';
import { controlAnimationsSchema } from '../src/tools/animations.ts';
import { renderStartRecordingSchema } from '../src/tools/rendering.ts';

const NEW_TOOLS = [
  'performance_start_trace',
  'performance_stop_trace',
  'performance_analyze_insight',
  'performance_analyze_custom_track',
  'screencast_start',
  'screencast_stop',
  'get_visibility_diagnostics',
  'render_start_recording',
  'render_stop_recording',
  'get_render_frame',
  'list_animations',
  'control_animations',
];

describe('新工具注册与元数据', () => {
  it('注册表共 41 个工具，12 个新工具全部唯一注册且为 page 工具', () => {
    expect(ALL_TOOLS).toHaveLength(41);
    const byName = new Map(ALL_TOOLS.map((t) => [t.name, t]));
    expect(byName.size).toBe(ALL_TOOLS.length);
    for (const name of NEW_TOOLS) {
      const t = byName.get(name);
      expect(t, name).toBeDefined();
      expect(t!.kind).toBe('page');
      expect(t!.title.length).toBeGreaterThan(0);
      expect(t!.description).toMatch(/[一-龥]/);
      expect(t!.inputSchema).toHaveProperty('pageId');
      const pageIdFieldSchema = t!.inputSchema.pageId as unknown as z.ZodType<number | undefined>;
      expect(pageIdFieldSchema.safeParse(undefined).success).toBe(true);
      expect(pageIdFieldSchema.safeParse(0).success).toBe(false);
    }
    // 保留原有性能指标工具
    expect(byName.get('get_performance_metrics')).toMatchObject({ kind: 'page', concurrency: 'page', blockedByDialog: true });
  });

  it('并发与弹窗策略符合共享资源与纯历史分析边界', () => {
    const byName = new Map(ALL_TOOLS.map((t) => [t.name, t]));
    expect(byName.get('performance_start_trace')).toMatchObject({ concurrency: 'exclusive', blockedByDialog: true });
    expect(byName.get('performance_stop_trace')).toMatchObject({ concurrency: 'exclusive' });
    expect(byName.get('performance_stop_trace')?.blockedByDialog).toBeFalsy();

    for (const name of ['performance_analyze_insight', 'performance_analyze_custom_track']) {
      expect(byName.get(name)).toMatchObject({ concurrency: 'page', annotations: expect.objectContaining({ readOnlyHint: true }) });
      expect(byName.get(name)?.blockedByDialog).toBeFalsy();
    }
    expect(byName.get('get_render_frame')).toMatchObject({ concurrency: 'page', annotations: expect.objectContaining({ readOnlyHint: true }) });
    expect(byName.get('get_render_frame')?.blockedByDialog).toBeFalsy();

    for (const name of ['screencast_start', 'get_visibility_diagnostics', 'render_start_recording', 'list_animations', 'control_animations']) {
      expect(byName.get(name)).toMatchObject({ concurrency: 'page', blockedByDialog: true });
    }
    // render_start_recording 可选落盘且改变会话状态：MUTATING（readOnlyHint:false）
    expect(byName.get('render_start_recording')).toMatchObject({ annotations: expect.objectContaining({ readOnlyHint: false }) });
    expect(byName.get('render_stop_recording')?.blockedByDialog).toBeFalsy();
    expect(byName.get('screencast_stop')?.blockedByDialog).toBeFalsy();
  });

  it('严格嵌套 targets 与 maxDuration/include 参数校验', () => {
    const schema = z.object(renderStartRecordingSchema).strict();
    expect(schema.safeParse({ targets: [{ selector: '.menu' }] }).success).toBe(true);
    expect(schema.safeParse({ targets: [{ selector: '.a' }, { uid: '1_1' }] }).success).toBe(true);
    // 嵌套对象未知字段必须被拒绝
    expect(schema.safeParse({ targets: [{ selector: '.menu', extra: 1 }] }).success).toBe(false);
    // 顶层未知字段拒绝
    expect(schema.safeParse({ targets: [{ selector: '.menu' }], unknownTop: true }).success).toBe(false);
    expect(schema.safeParse({ targets: [] }).success).toBe(false);
    expect(schema.safeParse({ targets: Array.from({ length: 9 }, (_, i) => ({ selector: `.t${i}` })) }).success).toBe(false);
    expect(schema.safeParse({ targets: [{ selector: '.a' }], maxDuration: 60001 }).success).toBe(false);
    expect(schema.safeParse({ targets: [{ selector: '.a' }], include: ['unknown-section'] }).success).toBe(false);
  });

  it('emulate cpuThrottlingRate 与 control_animations 条件字段 schema 约束', () => {
    const emu = z.object(emulateSchema).strict();
    expect(emu.safeParse({ cpuThrottlingRate: 4 }).success).toBe(true);
    expect(emu.safeParse({ cpuThrottlingRate: 1 }).success).toBe(true);
    expect(emu.safeParse({ cpuThrottlingRate: 0.5 }).success).toBe(false);
    expect(emu.safeParse({ cpuThrottlingRate: 0 }).success).toBe(false);

    const ctrl = z.object(controlAnimationsSchema).strict();
    expect(ctrl.safeParse({ selector: '.a', action: 'seek', timeMs: 100 }).success).toBe(true);
    expect(ctrl.safeParse({ selector: '.a', action: 'seek', timeMs: -1 }).success).toBe(false);
    expect(ctrl.safeParse({ all: true, action: 'setPlaybackRate', playbackRate: 0.25 }).success).toBe(true);
    expect(ctrl.safeParse({ all: true, action: 'setPlaybackRate', playbackRate: 0 }).success).toBe(false);
    expect(ctrl.safeParse({ all: true, action: 'fly' }).success).toBe(false);
  });

  it('页面 close 事件自动触发 McpPage.dispose 清理录制与 CDP', async () => {
    const emitter = new EventEmitter();
    let offCalled = false;
    const page = Object.assign(emitter, {
      on: emitter.on.bind(emitter),
      off: (event: string, listener: (...args: unknown[]) => void) => {
        if (event === 'close') offCalled = true;
        return emitter.off(event, listener);
      },
      mainFrame: () => ({}),
      isClosed: () => false,
      url: () => 'about:blank',
      context: () => ({ browser: () => null }),
    });
    const mcpPage = new McpPage({
      id: 5,
      page: page as unknown as Page,
      context: {} as BrowserContext,
      contextKey: '__default__',
      target: 'browser',
      electronMode: null,
      frontend: 'desktop',
      viewport: { width: 1280, height: 720 },
      device: null,
      deviceProfile: null,
      allowInsecure: false,
    });
    // spy dispose
    let disposed = false;
    const origDispose = mcpPage.dispose.bind(mcpPage);
    mcpPage.dispose = () => {
      disposed = true;
      return origDispose();
    };
    emitter.emit('close');
    await new Promise((r) => setTimeout(r, 20));
    expect(disposed).toBe(true);
    expect(offCalled).toBe(true);
  });
});
