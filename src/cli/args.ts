/** CLI 参数序列化与时长解析。 */
import type { Options } from 'yargs';

/** 把解析后的 yargs argv 序列化为显式 CLI 参数数组，供 daemon 子进程使用。 */
export function serializeArgs(options: Record<string, Options>, argv: Record<string, unknown>): string[] {
  const args: string[] = [];
  for (const key of Object.keys(options)) {
    const value = argv[key];
    if (value === undefined || value === null) continue;
    const option = options[key];
    if (option !== undefined && value === option.default) continue;
    const kebabKey = key.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);
    if (typeof value === 'boolean') {
      args.push(value ? `--${kebabKey}` : `--no-${kebabKey}`);
    } else if (Array.isArray(value)) {
      for (const item of value) args.push(`--${kebabKey}=${String(item)}`);
    } else if (typeof value === 'object') {
      args.push(`--${kebabKey}=${JSON.stringify(value)}`);
    } else {
      args.push(`--${kebabKey}=${String(value)}`);
    }
  }
  return args;
}

export function parseDurationMs(label: string, value: unknown): number {
  if (typeof value !== 'string' || !/^\d+[smh]$/.test(value.trim())) {
    throw new Error(`Invalid ${label}: ${String(value)}（应为正整数后跟 s、m 或 h，例如 90s、5m、1h）`);
  }
  const text = value.trim();
  const amount = Number.parseInt(text.slice(0, -1), 10);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Invalid ${label}: ${text}（必须大于 0）`);
  }
  const unit = text.slice(-1);
  return amount * (unit === 's' ? 1_000 : unit === 'm' ? 60_000 : 3_600_000);
}
