/** toolSchemaHash / toolSchemaHashes：按单个工具计算 inputSchema 指纹，工具间互不牵连。 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z, type ZodRawShape } from 'zod';
import type { RegisteredContextTool } from '../src/tools/ToolDefinition.ts';
import { toolSchemaHash, toolSchemaHashes } from '../src/tools/toolSchemaHash.ts';
import { ALL_TOOLS } from '../src/tools/tools.ts';

const HASH_PATTERN = /^[0-9a-f]{16}$/;

function fakeTool(overrides: Partial<RegisteredContextTool> = {}): RegisteredContextTool {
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

function toolWithSchema(inputSchema: ZodRawShape, name = 'fake_tool'): RegisteredContextTool {
  return fakeTool({ name, inputSchema });
}

describe('toolSchemaHash', () => {
  it('相同输入多次调用得到稳定 16 位十六进制，且与规范化 JSON 的 sha256 前缀一致', () => {
    const tool = toolWithSchema({ pageId: z.number().int().optional(), uid: z.string() }, 'alpha');
    const first = toolSchemaHash(tool);
    const second = toolSchemaHash(tool);
    expect(first).toBe(second);
    expect(first).toHaveLength(16);
    expect(first).toMatch(HASH_PATTERN);

    const expectedPayload = JSON.stringify({
      name: tool.name,
      schema: z.toJSONSchema(z.object(tool.inputSchema), { io: 'input' }),
    });
    const expected = createHash('sha256').update(expectedPayload).digest('hex').slice(0, 16);
    expect(first).toBe(expected);
  });

  it('嵌套参数的说明不会影响兼容性，名为 description 的参数仍参与判定', () => {
    const make = (help: string) => toolWithSchema({
      target: z.object({ description: z.string().describe(help) }).describe(help),
    });
    expect(toolSchemaHash(make('原说明'))).toBe(toolSchemaHash(make('新说明')));
    expect(toolSchemaHash(make('原说明'))).not.toBe(toolSchemaHash(toolWithSchema({
      target: z.object({ description: z.number() }),
    })));
  });

  it('工具名或 inputSchema 字段变化改变该工具 hash；顺序不影响 map', () => {
    const a1 = toolWithSchema({ uid: z.string() }, 'alpha');
    const a2 = toolWithSchema({ uid: z.number() }, 'alpha');
    expect(toolSchemaHash(a1)).not.toBe(toolSchemaHash(a2));

    const b = toolWithSchema({ value: z.string().optional() }, 'beta');
    const mapAb = toolSchemaHashes([a1, b]);
    const mapBa = toolSchemaHashes([b, a1]);
    expect(mapAb).toEqual(mapBa);
    expect(Object.keys(mapAb)).toEqual(['alpha', 'beta']);
  });

  it('inputSchema optional 与 required、嵌套字段变化必须改变 hash', () => {
    expect(toolSchemaHash(toolWithSchema({ uid: z.string().optional() }))).not.toBe(
      toolSchemaHash(toolWithSchema({ uid: z.string() }))
    );
    const before = toolSchemaHash(toolWithSchema({ target: z.object({ uid: z.string() }) }));
    const after = toolSchemaHash(
      toolWithSchema({ target: z.object({ uid: z.string(), frameId: z.string().optional() }) })
    );
    expect(before).not.toBe(after);
  });

  it('修改无关工具不影响目标工具的 hash；title/description/handler 也不影响；同名 map 项后者覆盖前者', () => {
    const clickA = toolWithSchema({ selector: z.string() }, 'click');
    const clickB = { ...clickA, title: 'New title', description: 'new desc', handler: async () => 1 };
    const fillStr = toolWithSchema({ value: z.string() }, 'fill');
    const fillNum = toolWithSchema({ value: z.number() }, 'fill');
    expect(toolSchemaHash(fillStr)).not.toBe(toolSchemaHash(fillNum));

    const hashes1 = toolSchemaHashes([clickA, fillStr]);
    const hashes2 = toolSchemaHashes([clickB, fillStr]);
    expect(hashes2.click).toBe(hashes1.click);
    expect(hashes2.fill).toBe(hashes1.fill);

    const hashes3 = toolSchemaHashes([clickB, fillNum]);
    expect(hashes3.click).toBe(hashes1.click);
    expect(hashes3.fill).not.toBe(hashes1.fill);
    expect(hashes3.fill).toBe(toolSchemaHash(fillNum));

    // 同名工具在 map 中后值覆盖前值
    const overridden = toolSchemaHashes([clickA, fillStr, fillNum]);
    expect(overridden.fill).toBe(toolSchemaHash(fillNum));
    expect(overridden.click).toBe(hashes1.click);
  });

  it('真实工具集合按工具产出稳定指纹且工具数与契约一致', () => {
    const first = toolSchemaHashes(ALL_TOOLS);
    expect(first).toEqual(toolSchemaHashes(ALL_TOOLS));
    expect(Object.keys(first)).toHaveLength(ALL_TOOLS.length);
    for (const hash of Object.values(first)) expect(hash).toMatch(HASH_PATTERN);
  });
});
