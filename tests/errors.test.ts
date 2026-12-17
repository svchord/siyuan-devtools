/** 错误渲染与 Playwright 错误归类。 */
import { describe, expect, it } from 'vitest';
import { EnvironmentError, UserError, describeError, errorCode, firstLine, renderError } from '../src/core/errors.ts';
import { codeForError, jsonResult, toolError } from '../src/mcp/result.ts';

describe('errors', () => {
  it('firstLine 去 ANSI 并取第一行', () => {
    expect(firstLine('\u001b[31m第一行\u001b[0m\n第二行')).toBe('第一行');
    expect(firstLine('\n\n  ')).toBe('');
  });

  it('renderError 区分 User / Environment / 内部错误', () => {
    expect(renderError(new UserError('参数坏了', 'BAD_ARG'))).toBe('[BAD_ARG] 参数坏了');
    expect(renderError(new UserError('普通问题'))).toBe('普通问题');
    expect(renderError(new EnvironmentError('没有 Chrome', 'NO_BROWSER'))).toContain('[NO_BROWSER]');
    expect(renderError(new Error('boom'))).toContain('内部错误');
  });

  it('errorCode 与 describeError', () => {
    expect(errorCode(new UserError('x', 'X'))).toBe('X');
    expect(errorCode(new Error('x'))).toBe('INTERNAL_ERROR');
    expect(describeError(new Error('a\nb'))).toBe('a');
  });
});

describe('MCP result helpers', () => {
  it('jsonResult 输出紧凑 JSON', () => {
    const result = jsonResult({ ok: true, n: 1 });
    expect(result.content[0]).toEqual({ type: 'text', text: '{"ok":true,"n":1}' });
  });

  it('toolError 输出稳定 code', () => {
    const mapped = codeForError(new Error('strict mode violation: locator resolved to 2 elements'));
    expect(mapped).toBe('SELECTION_AMBIGUOUS');
    const result = toolError(new UserError('找不到页面', 'PAGE_NOT_FOUND'));
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
      code: 'PAGE_NOT_FOUND',
      message: '找不到页面',
    });
  });
});