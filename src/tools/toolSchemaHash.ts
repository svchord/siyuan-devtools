/** 单工具 schema 指纹：CLI 只在与 daemon 对应工具 schema 不一致时阻断该工具，避免无关工具改动误伤全部调用。 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AnyToolDefinition } from './ToolDefinition.ts';

export function toolSchemaHash(tool: AnyToolDefinition): string {
  const payload = {
    name: tool.name,
    schema: z.toJSONSchema(z.object(tool.inputSchema), {
      io: 'input',
      // 只删 schema 注解，保留恰好叫 description 或 title 的输入字段。
      override({ jsonSchema }) {
        delete jsonSchema.description;
        delete jsonSchema.title;
      },
    }),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

export function toolSchemaHashes(tools: readonly AnyToolDefinition[]): Record<string, string> {
  const entries = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((tool) => [tool.name, toolSchemaHash(tool)] as const);
  return Object.fromEntries(entries);
}
