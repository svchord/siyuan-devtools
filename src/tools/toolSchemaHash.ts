/** 工具 schema 指纹：CLI 与 daemon 必须一致，防止版本不一致时参数被静默丢弃。 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AnyToolDefinition } from './ToolDefinition.ts';

export function toolSchemaHash(tools: readonly AnyToolDefinition[]): string {
  const payload = tools.map((tool) => ({
    name: tool.name,
    schema: z.toJSONSchema(z.object(tool.inputSchema)),
  }));
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}
