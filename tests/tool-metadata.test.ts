/** 工具元数据与 schema 契约：41 工具、12 个新工具名称/concurrency/blockedByDialog/严格嵌套目标与条件参数。 */
import { EventEmitter } from 'node:events';
import type { BrowserContext, Page } from 'playwright-core';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import type { McpContext } from '../src/McpContext.ts';
import { ToolHandler } from '../src/ToolHandler.ts';
import { ALL_TOOLS } from '../src/tools/tools.ts';
import { definePageTool, defineTool } from '../src/tools/ToolDefinition.ts';
import { compactInputSchema, pageIdField, requiredPageIdField } from '../src/tools/schemas/shared.ts';
import { emulateSchema } from '../src/tools/schemas/inspection.ts';
import { dragSchema } from '../src/tools/schemas/input.ts';
import { controlAnimationsSchema, renderStartRecordingSchema } from '../src/tools/schemas/rendering.ts';

import { makeMcpPage } from './helpers/mcpPage.ts';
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
    const mcpPage = makeMcpPage(page as unknown as Page, {
    id: 5,
    context: {} as BrowserContext,
    contextKey: null,
    target: 'browser',
    electronMode: null,
    frontend: 'desktop',
    viewport: { width: 1280, height: 720 },
    device: null,
    deviceProfile: null,
    allowInsecure: false,
  });
    // 记录 close 事件是否触发了 dispose
    let disposed = false;
    const origDispose = mcpPage.dispose.bind(mcpPage);
    mcpPage.dispose = () => {
      disposed = true;
      return origDispose();
    };
    emitter.emit('close');
    await vi.waitFor(() => expect(offCalled).toBe(true));
    expect(disposed).toBe(true);
  });
});

describe('ToolDefinition 工厂推导与单次变换', () => {
  const stubContext = (page: unknown) => ({
    taskQueue: { scheduleTask: async () => ({ release() {} }) },
    pageTaskQueue: () => ({ scheduleTask: async () => ({ release() {} }) }),
    getSelectedPageId: () => 7,
    getPage: () => page,
  }) as unknown as McpContext;

  it('definePageTool / defineTool 回调参数类型推导不退化', () => {
    const pageDef = definePageTool({ pageId: pageIdField, selector: z.string(), count: z.number().transform((n) => n + 1) })({
      name: 'typed_page',
      title: 'Typed',
      description: 'typed page',
      annotations: {},
      concurrency: 'page',
      handler: async ({ params }) => {
        expectTypeOf(params.pageId).toEqualTypeOf<number>();
        expectTypeOf(params.selector).toEqualTypeOf<string>();
        expectTypeOf(params.count).toEqualTypeOf<number>();
        return params;
      },
    });
    expectTypeOf(pageDef.kind).toEqualTypeOf<'page'>();

    const contextDef = defineTool({ key: z.string(), strictId: requiredPageIdField, flag: z.boolean().default(true) })({
      name: 'typed_context',
      title: 'Typed',
      description: 'typed context',
      annotations: {},
      concurrency: 'none',
      handler: async (args, manager) => {
        expectTypeOf(args.key).toEqualTypeOf<string>();
        expectTypeOf(args.strictId).toEqualTypeOf<number>();
        expectTypeOf(args.flag).toEqualTypeOf<boolean>();
        expectTypeOf(manager).toEqualTypeOf<McpContext>();
        return args;
      },
    });
    expectTypeOf(contextDef.kind).toEqualTypeOf<'context'>();

    const emptyContext = defineTool({})({
      name: 'empty_context',
      title: 'Empty',
      description: 'empty',
      annotations: {},
      concurrency: 'none',
      handler: async (args) => {
        expectTypeOf(args).not.toBeAny();
        return args;
      },
    });
    expect(emptyContext.kind).toBe('context');
  });

  it('transform 在非 validated 路径只执行一次，validated 路径不重复执行且空 context 参数不注入 pageId', async () => {
    const pageTransform = vi.fn((s: string) => s.trim().toUpperCase());
    const pageTool = definePageTool({ pageId: pageIdField, value: z.string().transform(pageTransform) })({
      name: 'transform_page',
      title: 'T',
      description: 'transform page',
      annotations: {},
      concurrency: 'none',
      handler: async ({ params }) => ({ received: params.value, pageId: params.pageId }),
    });
    const fakePage = { hasOpenDialog: () => false };
    const handler = new ToolHandler(pageTool);
    const first = await handler.handle({ value: ' abc ' }, stubContext(fakePage));
    expect(JSON.parse((first.content[0] as { text: string }).text)).toEqual({ received: 'ABC', pageId: 7 });
    expect(pageTransform).toHaveBeenCalledTimes(1);

    const validated = await handler.handle({ value: 'ALREADY' }, stubContext(fakePage), { validated: true });
    expect(JSON.parse((validated.content[0] as { text: string }).text)).toEqual({ received: 'ALREADY', pageId: 7 });
    expect(pageTransform).toHaveBeenCalledTimes(1);

    const ctxTransform = vi.fn((s: string) => `${s}!`);
    const ctxTool = defineTool({ key: z.string().transform(ctxTransform) })({
      name: 'transform_context',
      title: 'C',
      description: 'transform context',
      annotations: {},
      concurrency: 'none',
      handler: async (args) => ({ args, keys: Object.keys(args) }),
    });
    const ctxHandler = new ToolHandler(ctxTool);
    const ctxFirst = await ctxHandler.handle({ key: 'k' }, stubContext(fakePage));
    expect(JSON.parse((ctxFirst.content[0] as { text: string }).text)).toEqual({ args: { key: 'k!' }, keys: ['key'] });
    expect(ctxTransform).toHaveBeenCalledTimes(1);
    const ctxValidated = await ctxHandler.handle({ key: 'k!' }, stubContext(fakePage), { validated: true });
    expect(JSON.parse((ctxValidated.content[0] as { text: string }).text)).toEqual({ args: { key: 'k!' }, keys: ['key'] });
    expect(ctxTransform).toHaveBeenCalledTimes(1);

    const emptyTool = defineTool({})({
      name: 'empty_ctx',
      title: 'E',
      description: 'empty ctx',
      annotations: {},
      concurrency: 'none',
      handler: async (args) => ({ keys: Object.keys(args) }),
    });
    const emptyResult = await new ToolHandler(emptyTool).handle({}, stubContext(fakePage));
    expect(JSON.parse((emptyResult.content[0] as { text: string }).text)).toEqual({ keys: [] });
  });
});

describe('compact 与 full schema 校验规则一致性及嵌套 strict', () => {
  it('遍历 41 个工具：compact 与 full 的 strict JSON schema（去说明后）完全相同', () => {
    expect(ALL_TOOLS).toHaveLength(41);
    for (const tool of ALL_TOOLS) {
      const fullJson = z.toJSONSchema(z.object(tool.inputSchema).strict(), {
        io: 'input',
        override({ jsonSchema }) {
          delete jsonSchema.description;
        },
      });
      const compactJson = z.toJSONSchema(z.object(compactInputSchema(tool.inputSchema)).strict(), {
        io: 'input',
        override({ jsonSchema }) {
          delete jsonSchema.description;
        },
      });
      expect(compactJson, tool.name).toEqual(fullJson);
    }
  });

  it('drag.from/to 在 full 与 compact 下均 strict，render.targets 亦 strict', () => {
    const full = z.object(dragSchema).strict();
    const compact = z.object(compactInputSchema(dragSchema)).strict();
    const cases: Array<{ args: unknown; ok: boolean }> = [
      { args: { from: { selector: '.a' }, to: { uid: '1_2' } }, ok: true },
      { args: { from: { blockId: 'b-1', dataType: 'NodeParagraph' }, to: { dataSubtype: 'h2' } }, ok: true },
      { args: { from: { selector: '.a', extra: 1 }, to: { selector: '.b' } }, ok: false },
      { args: { from: { selector: '.a' }, to: { selector: '.b', bogus: 'x' } }, ok: false },
      { args: { from: { selector: '' }, to: { selector: '.b' } }, ok: false },
      { args: { from: { selector: '.a' }, to: { uid: '' } }, ok: false },
    ];
    for (const c of cases) {
      expect(full.safeParse(c.args).success, JSON.stringify(c.args)).toBe(c.ok);
      expect(compact.safeParse(c.args).success, `compact ${JSON.stringify(c.args)}`).toBe(c.ok);
    }

    const renderFull = z.object(renderStartRecordingSchema).strict();
    const renderCompact = z.object(compactInputSchema(renderStartRecordingSchema)).strict();
    for (const s of [renderFull, renderCompact]) {
      expect(s.safeParse({ targets: [{ selector: '.a', extra: 1 }] }).success).toBe(false);
      expect(s.safeParse({ targets: [{ selector: '.a' }] }).success).toBe(true);
      expect(s.safeParse({ targets: [] }).success).toBe(false);
    }
  });
});
