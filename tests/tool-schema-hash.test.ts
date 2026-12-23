/** toolSchemaHash：只哈希工具名与 inputSchema，CLI 与 daemon 必须得到一致的指纹。 */
import { describe, expect, it } from 'vitest';
import { z, type ZodRawShape } from 'zod';
import type { AnyToolDefinition } from '../src/tools/ToolDefinition.ts';
import { toolSchemaHash } from '../src/tools/toolSchemaHash.ts';
import { ALL_TOOLS } from '../src/tools/tools.ts';

const HASH_PATTERN = /^[0-9a-f]{16}$/;

/** 最小 fake 工具定义，默认字段均可被单个用例覆盖。 */
function fakeTool(overrides: Partial<AnyToolDefinition> = {}): AnyToolDefinition {
  return {
    kind: 'context',
    name: 'fake_tool',
    title: 'Fake Tool',
    description: 'fake tool for schema hash tests',
    inputSchema: {},
    annotations: {},
    concurrency: 'none',
    handler: async () => undefined,
    ...overrides,
  };
}

function toolWithSchema(inputSchema: ZodRawShape, name = 'fake_tool'): AnyToolDefinition {
  return fakeTool({ name, inputSchema });
}

describe('toolSchemaHash', () => {
  it('相同输入多次调用得到相同结果，且为 16 位小写十六进制', () => {
    const tools = [
      toolWithSchema({ pageId: z.number().int().optional() }, 'alpha'),
      toolWithSchema({ uid: z.string(), selector: z.string().optional() }, 'beta'),
    ];

    const first = toolSchemaHash(tools);
    const second = toolSchemaHash(tools);
    const rebuilt = toolSchemaHash([
      toolWithSchema({ pageId: z.number().int().optional() }, 'alpha'),
      toolWithSchema({ uid: z.string(), selector: z.string().optional() }, 'beta'),
    ]);

    expect(first).toBe(second);
    expect(first).toBe(rebuilt);
    expect(first).toHaveLength(16);
    expect(first).toMatch(HASH_PATTERN);
  });

  it('工具名变化必须改变 hash', () => {
    const schema = { uid: z.string() };
    const a = toolSchemaHash([toolWithSchema(schema, 'take_snapshot')]);
    const b = toolSchemaHash([toolWithSchema(schema, 'take_screenshot')]);

    expect(a).not.toBe(b);
    expect(a).toMatch(HASH_PATTERN);
    expect(b).toMatch(HASH_PATTERN);
  });

  it('工具顺序变化必须改变 hash', () => {
    const alpha = toolWithSchema({ uid: z.string() }, 'alpha');
    const beta = toolWithSchema({ pageId: z.number() }, 'beta');

    const ab = toolSchemaHash([alpha, beta]);
    const ba = toolSchemaHash([beta, alpha]);

    expect(ab).not.toBe(ba);
  });

  it('inputSchema 新增字段必须改变 hash', () => {
    const before = toolSchemaHash([toolWithSchema({ uid: z.string() })]);
    const after = toolSchemaHash([toolWithSchema({ uid: z.string(), selector: z.string() })]);

    expect(before).not.toBe(after);
  });

  it('inputSchema 字段类型变化必须改变 hash', () => {
    const before = toolSchemaHash([toolWithSchema({ value: z.string() })]);
    const after = toolSchemaHash([toolWithSchema({ value: z.number() })]);

    expect(before).not.toBe(after);
  });

  it('inputSchema optional 与 required 变化必须改变 hash', () => {
    const optional = toolSchemaHash([toolWithSchema({ uid: z.string().optional() })]);
    const required = toolSchemaHash([toolWithSchema({ uid: z.string() })]);

    expect(optional).not.toBe(required);
  });

  it('inputSchema 嵌套字段变化必须改变 hash', () => {
    const before = toolSchemaHash([
      toolWithSchema({
        target: z.object({
          uid: z.string(),
          selector: z.string().optional(),
        }),
      }),
    ]);
    const nestedTypeChanged = toolSchemaHash([
      toolWithSchema({
        target: z.object({
          uid: z.number(),
          selector: z.string().optional(),
        }),
      }),
    ]);
    const nestedFieldAdded = toolSchemaHash([
      toolWithSchema({
        target: z.object({
          uid: z.string(),
          selector: z.string().optional(),
          frameId: z.string().optional(),
        }),
      }),
    ]);

    expect(before).not.toBe(nestedTypeChanged);
    expect(before).not.toBe(nestedFieldAdded);
    expect(nestedTypeChanged).not.toBe(nestedFieldAdded);
  });

  it('title / description / handler 变化不影响 hash', () => {
    const schema = { uid: z.string(), pageId: z.number().optional() };
    const base = toolSchemaHash([
      fakeTool({
        name: 'alpha',
        title: 'Alpha',
        description: 'first description',
        inputSchema: schema,
        handler: async () => 'one',
      }),
    ]);
    const changed = toolSchemaHash([
      fakeTool({
        name: 'alpha',
        title: 'Alpha Renamed',
        description: 'second description',
        inputSchema: schema,
        handler: async () => ({ different: true }),
      }),
    ]);

    expect(changed).toBe(base);
  });

  it('空工具列表返回稳定值', () => {
    const first = toolSchemaHash([]);
    const second = toolSchemaHash([]);

    expect(first).toBe(second);
    // sha256('[]') 的前 16 位，空注册表的指纹不应随运行变化。
    expect(first).toBe('4f53cda18c2baa0c');
    expect(first).toMatch(HASH_PATTERN);
  });

  it('真实工具集合的 hash 稳定且固定为当前契约指纹', () => {
    expect(ALL_TOOLS.length).toBe(23);

    const first = toolSchemaHash(ALL_TOOLS);
    const second = toolSchemaHash(ALL_TOOLS);

    expect(first).toBe(second);
    expect(first).toHaveLength(16);
    expect(first).toMatch(HASH_PATTERN);
    // 契约指纹：工具名或 inputSchema 变化会让这里失败。
    // 确认变更是有意为之（可能需要同步 README / tools.md 与 tests/__snapshots__/mcp-tools-list.json）后再更新常量。
    expect(first).toBe('814a2430007e7a40');
  });
});
