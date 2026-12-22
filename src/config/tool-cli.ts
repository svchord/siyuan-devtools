/** 从工具 zod schema 动态生成 CLI 参数定义与参数提取逻辑。 */
import type { Options } from 'yargs';
import type { AnyToolDefinition } from '../tools/ToolDefinition.ts';

export type CliOptionKind = 'text' | 'number' | 'boolean' | 'enum' | 'array' | 'object';

export interface ToolCliOption {
  name: string;
  kind: CliOptionKind;
  option: Options;
}

export interface ToolCliSpec {
  options: Record<string, Options>;
  args: ToolCliOption[];
}

interface ZodDefLike {
  type?: string;
  innerType?: unknown;
  element?: unknown;
}

function zodDef(field: unknown): ZodDefLike | undefined {
  return (field as { _zod?: { def?: ZodDefLike } } | null)?._zod?.def;
}

function descriptionOf(field: unknown): string | undefined {
  const value = (field as { description?: unknown } | null)?.description;
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function unwrapZod(field: unknown): { schema: unknown; description: string } {
  let current = field;
  let description = descriptionOf(current);
  for (let depth = 0; depth < 8; depth++) {
    const def = zodDef(current);
    if (
      def?.type !== 'optional' &&
      def?.type !== 'nullable' &&
      def?.type !== 'default' &&
      def?.type !== 'prefault' &&
      def?.type !== 'readonly' &&
      def?.type !== 'nonoptional'
    ) {
      break;
    }
    if (def.innerType === undefined) break;
    current = def.innerType;
    description ??= descriptionOf(current);
  }
  return { schema: current, description: description ?? '' };
}

function parseJsonObjectOption(name: string): (value: unknown) => unknown {
  return (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed;
    } catch {
      // 下面统一抛出可读错误。
    }
    throw new Error(`--${name} 需要 JSON 对象，例如 '{"uid":"1_1"}'`);
  };
}

function optionForField(name: string, field: unknown): ToolCliOption {
  const { schema, description } = unwrapZod(field);
  const def = zodDef(schema);
  const type = def?.type ?? 'string';
  const option: Options = {};
  if (description) option.describe = description;
  if (type === 'string') {
    option.type = 'string';
    return { name, kind: 'text', option };
  }
  if (type === 'number' || type === 'int') {
    option.type = 'number';
    return { name, kind: 'number', option };
  }
  if (type === 'boolean') {
    option.type = 'boolean';
    return { name, kind: 'boolean', option };
  }
  if (type === 'enum') {
    const raw = (schema as { options?: readonly unknown[] }).options ?? [];
    option.type = 'string';
    option.choices = raw.map((item) => String(item));
    return { name, kind: 'enum', option };
  }
  if (type === 'array') {
    option.type = 'array';
    return { name, kind: 'array', option };
  }
  if (type === 'object') {
    option.type = 'string';
    option.coerce = parseJsonObjectOption(name);
    return { name, kind: 'object', option };
  }
  option.type = 'string';
  return { name, kind: 'text', option };
}

/** 为单个工具生成 yargs options（flag 名为 schema 字段 camelCase）。 */
export function buildToolCliSpec(tool: AnyToolDefinition): ToolCliSpec {
  const args: ToolCliOption[] = [];
  const options: Record<string, Options> = {};
  for (const [name, field] of Object.entries(tool.inputSchema)) {
    const info = optionForField(name, field);
    args.push(info);
    options[name] = info.option;
  }
  return { options, args };
}

export function extractToolArgs(
  spec: ToolCliSpec,
  argv: Record<string, unknown>,
  restore: (value: unknown) => unknown
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const arg of spec.args) {
    if (!Object.prototype.hasOwnProperty.call(argv, arg.name)) continue;
    const value = argv[arg.name];
    if (value === undefined) continue;
    result[arg.name] = restore(value);
  }
  return result;
}

const LITERAL_ARG_PREFIX = '\0literal:';
const NEGATIVE_NUMBER = /^-([0-9]+(\.[0-9]+)?|\.[0-9]+)$/;
const GLOBAL_OPTION_KINDS = new Map<string, CliOptionKind>([
  ['sessionId', 'text'],
  ['outputFormat', 'enum'],
  ['rpcTimeout', 'text'],
  ['help', 'boolean'],
  ['version', 'boolean'],
]);

function canonicalOptionName(token: string): string {
  let name = token.replace(/^-+/, '');
  const eq = name.indexOf('=');
  if (eq !== -1) name = name.slice(0, eq);
  if (name.startsWith('no-')) name = name.slice(3);
  return name.replace(/-([a-z])/g, (_, char: string) => char.toUpperCase());
}

function findCommandIndex(argv: readonly string[]): number {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('-')) return i;
    if (!token.startsWith('--')) return -1;
    const name = canonicalOptionName(token);
    const kind = GLOBAL_OPTION_KINDS.get(name);
    if (kind === undefined) return -1;
    if (token.includes('=') || token.startsWith('--no-')) continue;
    if (kind === 'boolean') {
      if (/^(true|false)$/.test(argv[i + 1] ?? '')) i++;
    } else if (
      i + 1 < argv.length &&
      (!argv[i + 1]!.startsWith('-') || NEGATIVE_NUMBER.test(argv[i + 1]!))
    ) {
      i++;
    }
  }
  return -1;
}

/**
 * 保护以 '-' 开头的文本参数值，避免被 yargs 当成下一个 flag。
 * 与官方 shieldLiteralArgs 对齐，但这里所有工具参数都是命名 flag，不处理位置参数。
 */
export function shieldToolLiteralArgs(
  rawArgs: readonly string[],
  commandSpecs: ReadonlyMap<string, ToolCliSpec>
): { argv: string[]; restore: (value: unknown) => unknown } {
  const commandIndex = findCommandIndex(rawArgs);
  const spec = commandIndex === -1 ? undefined : commandSpecs.get(rawArgs[commandIndex]!);
  if (!spec) return { argv: [...rawArgs], restore: (value) => value };

  const kinds = new Map<string, CliOptionKind>();
  for (const [name, kind] of GLOBAL_OPTION_KINDS) kinds.set(name, kind);
  for (const arg of spec.args) kinds.set(arg.name, arg.kind);

  const literals = new Map<string, string>();
  const shield = (token: string, result: string[]): void => {
    const placeholder = `${LITERAL_ARG_PREFIX}${literals.size}`;
    literals.set(placeholder, token);
    result.push(placeholder);
  };
  const isKnownOption = (token: string): boolean => {
    if (!token.startsWith('-')) return false;
    if (token === '--' || NEGATIVE_NUMBER.test(token)) return false;
    return kinds.has(canonicalOptionName(token));
  };

  const result = rawArgs.slice(0, commandIndex + 1);
  for (let i = commandIndex + 1; i < rawArgs.length; i++) {
    const token = rawArgs[i]!;
    if (token === '--') {
      // 没有位置参数；保留给 yargs 报未知参数。
      result.push(token);
      continue;
    }
    if (!token.startsWith('-') || NEGATIVE_NUMBER.test(token)) {
      result.push(token);
      continue;
    }
    const name = canonicalOptionName(token);
    const kind = kinds.get(name);
    if (kind === undefined) {
      result.push(token);
      continue;
    }
    result.push(token);
    if (token.includes('=')) continue;
    if (kind === 'boolean') {
      if (/^(true|false)$/.test(rawArgs[i + 1] ?? '')) result.push(rawArgs[++i]!);
      continue;
    }
    if (kind === 'array') {
      while (i + 1 < rawArgs.length && !rawArgs[i + 1]!.startsWith('-')) {
        result.push(rawArgs[++i]!);
      }
      continue;
    }
    if (i + 1 >= rawArgs.length) continue;
    const value = rawArgs[++i]!;
    if (kind === 'text' || kind === 'object') {
      if (value !== '--' && value.startsWith('-') && !isKnownOption(value)) {
        shield(value, result);
      } else {
        result.push(value);
      }
    } else {
      result.push(value);
    }
  }

  const restore = (value: unknown): unknown => {
    if (typeof value === 'string') return literals.get(value) ?? value;
    if (Array.isArray(value)) return value.map(restore);
    return value;
  };
  return { argv: result, restore };
}