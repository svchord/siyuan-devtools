/** 与领域无关的轻量类型守卫与字符串工具。 */

/** 是否为非 null、非数组的对象（不要求 plain object 原型）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ANSI_ESCAPE_PATTERN = new RegExp('\\u001b\\[[0-9;?]*[ -/]*[@-~]', 'g');

/** 去掉 ANSI 转义序列。 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, '');
}
