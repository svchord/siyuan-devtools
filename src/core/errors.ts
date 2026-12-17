/**
 * 错误类型。
 *
 * - `UserError`：调用方输入/状态问题，带稳定 `code`。
 * - `EnvironmentError`：浏览器/磁盘/权限等环境问题。
 * - 其它异常：内部 bug，统一归为 `INTERNAL_ERROR`。
 */

export class UserError extends Error {
  override readonly name = 'UserError';
  readonly code: string;
  constructor(message: string, code = 'USER_ERROR') {
    super(message);
    this.code = code;
  }
}

export class EnvironmentError extends Error {
  override readonly name = 'EnvironmentError';
  readonly code: string;
  constructor(message: string, code = 'ENVIRONMENT_ERROR') {
    super(message);
    this.code = code;
  }
}

/** 去掉 ANSI 颜色码并取第一条非空行。 */
export function firstLine(text: string): string {
  const clean = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const line = clean.split('\n').find((item) => item.trim().length > 0);
  return line === undefined ? clean.trim() : line.trim();
}

/** 把任意异常转成一行人读消息。 */
export function describeError(cause: unknown): string {
  return firstLine(cause instanceof Error ? cause.message : String(cause));
}

/** 取异常的错误码；非本工具异常归为 INTERNAL_ERROR。 */
export function errorCode(cause: unknown): string {
  if (cause instanceof UserError || cause instanceof EnvironmentError) return cause.code;
  return 'INTERNAL_ERROR';
}

/** 把异常渲染成人读文本（install CLI 使用）。 */
export function renderError(cause: unknown): string {
  if (cause instanceof UserError) {
    return cause.code === 'USER_ERROR' ? cause.message : `[${cause.code}] ${cause.message}`;
  }
  if (cause instanceof EnvironmentError) {
    const body = `环境错误：${describeError(cause)}`;
    return cause.code === 'ENVIRONMENT_ERROR' ? body : `[${cause.code}] ${body}`;
  }
  return `内部错误：${describeError(cause)}（这是本工具的 bug，请带复现步骤反馈）`;
}