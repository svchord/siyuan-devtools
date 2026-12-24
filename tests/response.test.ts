/** 统一响应模型：structuredContent、错误格式与 CLI JSON 输出。 */
import { describe, expect, it } from 'vitest';
import { handleResponse } from '../src/daemon/client.ts';
import { jsonResult, textWithStructuredResult, toolError } from '../src/McpResponse.ts';
import { UserError } from '../src/utils/errors.ts';

describe('McpResponse', () => {
  it('jsonResult 对对象同时输出 text 与 structuredContent', () => {
    const result = jsonResult({ pages: [] });
    expect(result.content).toEqual([{ type: 'text', text: '{"pages":[]}' }]);
    expect(result.structuredContent).toEqual({ pages: [] });
  });

  it('jsonResult 对数组/原始值不写 structuredContent', () => {
    const result = jsonResult([1, 2]);
    expect(result.content).toEqual([{ type: 'text', text: '[1,2]' }]);
    expect(result.structuredContent).toBeUndefined();
  });

  it('textWithStructuredResult 保留文本正文并提供结构化数据', () => {
    const result = textWithStructuredResult('snapshot text', { pageId: 1, snapshot: 'snapshot text', count: 0, truncated: false });
    expect(result.content[0]).toEqual({ type: 'text', text: 'snapshot text' });
    expect(result.structuredContent).toMatchObject({ pageId: 1, count: 0 });
  });

  it('toolError 统一为 {code,message} JSON', () => {
    const result = toolError(new UserError('页面不存在', 'PAGE_NOT_FOUND'));
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
      code: 'PAGE_NOT_FOUND',
      message: '页面不存在',
    });
  });
});

describe('CLI handleResponse', () => {
  it('JSON 输出直接返回 structuredContent，不再包一层字符串数组', async () => {
    const response = jsonResult({ pages: [] });
    expect(await handleResponse(response, 'json')).toBe('{"pages":[]}');
  });

  it('textWithStructuredResult 的 JSON 输出从 content 补回 text 字段', async () => {
    const response = textWithStructuredResult('- button "ok" [uid=1_1]', {
      pageId: 1,
      mode: 'dom',
      count: 1,
      truncated: false,
    });
    expect(JSON.parse(await handleResponse(response, 'json'))).toEqual({
      pageId: 1,
      mode: 'dom',
      count: 1,
      truncated: false,
      text: '- button "ok" [uid=1_1]',
    });
  });

  it('JSON 错误输出解析为结构化对象', async () => {
    const response = toolError(new UserError('页面不存在', 'PAGE_NOT_FOUND'));
    expect(JSON.parse(await handleResponse(response, 'json'))).toEqual({
      code: 'PAGE_NOT_FOUND',
      message: '页面不存在',
    });
  });

  it('非 JSON 错误文本包装为 {message}', async () => {
    const output = await handleResponse(
      { isError: true, content: [{ type: 'text', text: 'Input validation error: bad input' }] },
      'json'
    );
    expect(JSON.parse(output)).toEqual({ message: 'Input validation error: bad input' });
  });

  it('Markdown 模式保持纯文本', async () => {
    const response = textWithStructuredResult('snapshot text', { snapshot: 'snapshot text' });
    expect(await handleResponse(response, 'md')).toBe('snapshot text');
  });
});