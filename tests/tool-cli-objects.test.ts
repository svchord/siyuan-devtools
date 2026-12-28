/** CLI 对象数组参数（array of objects）：多个 JSON 对象 / 单个 JSON 数组 / literal 恢复顺序 / 错误提示。 */
import { describe, expect, it } from 'vitest';
import yargs from 'yargs';
import { z } from 'zod';
import {
  buildToolCliSpec,
  extractToolArgs,
  shieldToolLiteralArgs,
} from '../src/config/tool-cli.ts';
import { compactInputSchema } from '../src/tools/ToolDefinition.ts';
import { ALL_TOOLS } from '../src/tools/tools.ts';

const renderTool = ALL_TOOLS.find((t) => t.name === 'render_start_recording')!;
const waitForTool = ALL_TOOLS.find((t) => t.name === 'wait_for')!;
const dragTool = ALL_TOOLS.find((t) => t.name === 'drag')!;

describe('tool-cli 对象数组解析', () => {
  it('从 schema 推导 objectArray，普通 array 与 object 参数不受影响', () => {
    const spec = buildToolCliSpec(renderTool);
    const byName = new Map(spec.args.map((a) => [a.name, a]));
    expect(byName.get('targets')?.kind).toBe('objectArray');
    expect(byName.get('include')?.kind).toBe('array');
    expect(byName.get('include')?.option.type).toBe('array');

    expect(buildToolCliSpec(waitForTool).args.find((a) => a.name === 'text')?.kind).toBe('array');
    expect(buildToolCliSpec(dragTool).args.find((a) => a.name === 'from')?.kind).toBe('object');
  });

  it('支持 --targets obj1 obj2、单个 JSON 数组、混合传入及已解析对象', () => {
    const spec = buildToolCliSpec(renderTool);
    expect(
      extractToolArgs(spec, { targets: ['{"selector":".menu"}', '{"uid":"1_2"}'] }, (v) => v)
    ).toEqual({ targets: [{ selector: '.menu' }, { uid: '1_2' }] });

    expect(
      extractToolArgs(
        spec,
        { targets: [JSON.stringify([{ blockId: '20240101-abcdefg', dataType: 'NodeParagraph' }, { selector: '.item' }])] },
        (v) => v
      )
    ).toEqual({ targets: [{ blockId: '20240101-abcdefg', dataType: 'NodeParagraph' }, { selector: '.item' }] });

    // 混合对象与数组、以及调用方直接传对象数组
    expect(
      extractToolArgs(spec, { targets: ['{"selector":".a"}', [{ selector: '.b' }]] }, (v) => v)
    ).toEqual({ targets: [{ selector: '.a' }, { selector: '.b' }] });
    expect(extractToolArgs(spec, { targets: [{ selector: '.c' }] }, (v) => v)).toEqual({
      targets: [{ selector: '.c' }],
    });
  });

  it('先 restore literal 占位符再解析 JSON，坏 JSON/非对象给出可读参数名提示', () => {
    const specs = new Map(ALL_TOOLS.map((t) => [t.name, buildToolCliSpec(t)]));
    const shielded = shieldToolLiteralArgs(
      ['render_start_recording', '--pageId', '2', '--targets', '{"selector":".menu"}', '{"selector":".item"}'],
      specs
    );
    // 模拟 yargs array 解析结果：元素为原 token（或 placeholder）
    const spec = specs.get('render_start_recording')!;
    const restored = extractToolArgs(spec, { pageId: 2, targets: shielded.argv.slice(4) }, shielded.restore);
    expect(restored).toEqual({
      pageId: 2,
      targets: [{ selector: '.menu' }, { selector: '.item' }],
    });

    // 使用与 shieldToolLiteralArgs 相同的递归 restore：数组元素先恢复成原始 JSON 字符串再 parse
    const placeholder = '\0literal:0';
    const literals = new Map<string, string>([[placeholder, '{"selector":".starts-with-dash"}']]);
    const restore = (value: unknown): unknown => {
      if (typeof value === 'string') return literals.get(value) ?? value;
      if (Array.isArray(value)) return value.map(restore);
      return value;
    };
    const byPlaceholder = extractToolArgs(
      spec,
      { targets: [placeholder, '{"uid":"2_1"}'] },
      restore
    );
    expect(byPlaceholder).toEqual({
      targets: [{ selector: '.starts-with-dash' }, { uid: '2_1' }],
    });

    expect(() => extractToolArgs(spec, { targets: ['not-json'] }, (v) => v)).toThrow(/--targets.*JSON/);
    expect(() => extractToolArgs(spec, { targets: ['123'] }, (v) => v)).toThrow(/--targets.*JSON 对象/);
    expect(() => extractToolArgs(spec, { targets: ['{"a":1}', 'null'] }, (v) => v)).toThrow(/第 2 项.*JSON 对象/);
    expect(() => extractToolArgs(spec, { targets: ['[{"a":1},2]'] }, (v) => v)).toThrow(/第 2 个元素不是 JSON 对象/);
  });

  it('与 yargs array 解析集成：--targets 多次/多值收集后被正确提取', async () => {
    const spec = buildToolCliSpec(renderTool);
    const argv = await yargs(['--targets', '{"selector":".a"}', '{"selector":".b"}'])
      .options(spec.options)
      .strict()
      .parseAsync();
    expect(Array.isArray(argv.targets)).toBe(true);
    expect(extractToolArgs(spec, argv as Record<string, unknown>, (v) => v)).toEqual({
      targets: [{ selector: '.a' }, { selector: '.b' }],
    });
  });

  it('CLI flag 说明完整（含 new_page 与全部 41 工具），而 MCP 紧凑副本不改变校验/strict/转换规则', () => {
    const npSpec = buildToolCliSpec(ALL_TOOLS.find((t) => t.name === 'new_page')!);
    expect(npSpec.args.find((a) => a.name === 'target')?.option.describe).toContain('electron');
    expect(npSpec.args.find((a) => a.name === 'timeout')?.option.describe).toContain('ms');

    // 所有 41 个工具的所有顶层 flag 都必须有非空说明（防 CLI --help 回归）
    for (const tool of ALL_TOOLS) {
      const spec = buildToolCliSpec(tool);
      for (const arg of spec.args) {
        expect(typeof arg.option.describe, `${tool.name}.${arg.name} 缺少 --help 描述`).toBe('string');
        expect(String(arg.option.describe).trim().length, `${tool.name}.${arg.name}`).toBeGreaterThan(0);
      }
    }

    // 原 schema 在 inputSchema 上也保留 description 供 ToolHandler/CLI 使用
    const targetsZod = renderTool.inputSchema.targets as (z.ZodType & { description?: string }) | undefined;
    expect(String(targetsZod?.description)).toContain('1–8');

    // 紧凑 MCP 副本：校验规则（strict 嵌套、minItems 等）完全一致，仅展示 schema 去掉字段 description
    const compactShape = compactInputSchema(renderTool.inputSchema);
    const fullSchema = z.object(renderTool.inputSchema).strict();
    const compactSchema = z.object(compactShape).strict();
    const cases: unknown[] = [
      { targets: [{ selector: '.a' }] },
      { targets: [] },
      { targets: [{ selector: '.a', unknownNested: 1 }] },
      { targets: [{ selector: '.a' }], unknownTop: 1 },
      { targets: [{ selector: '.a' }], maxDuration: 70_000 },
    ];
    for (const c of cases) {
      expect(compactSchema.safeParse(c).success).toBe(fullSchema.safeParse(c).success);
    }
    const compactJson = z.toJSONSchema(compactSchema, { io: 'input' }) as unknown as {
      properties: { targets: { items: { properties: Record<string, { description?: string } | undefined> } }; include: { description?: string } };
    };
    expect(compactJson.properties.targets.items.properties.selector?.description).toBeUndefined();
    expect(compactJson.properties.include.description).toBeUndefined();
  });
});
