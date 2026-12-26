/** NetworkCollector 与网络详情工具：摘要列表、稳定 ID、过滤分页、失败/重定向与大响应体落盘。 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page, Request, Response } from 'playwright-core';
import { ArtifactStore } from '../src/ArtifactStore.ts';
import { NetworkCollector } from '../src/collectors/NetworkCollector.ts';
import { McpPage } from '../src/McpPage.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempStore(): ArtifactStore {
  const dir = mkdtempSync(join(tmpdir(), 'syd-network-test-'));
  tempDirs.push(dir);
  return new ArtifactStore({ directory: dir });
}

function fakePage() {
  const emitter = new EventEmitter();
  const page = Object.assign(emitter, {
    mainFrame: () => ({}),
    locator: () => ({ count: async () => 0 }),
    context: () => ({ newCDPSession: vi.fn() }),
  });
  return { page: page as unknown as Page, emitter };
}

function makeRequest(options: {
  method?: string;
  url?: string;
  resourceType?: string;
  headers?: Record<string, string>;
  postData?: string | null;
  redirectedFrom?: Request | null;
  failure?: { errorText: string } | null;
} = {}): Request {
  return {
    method: () => options.method ?? 'GET',
    url: () => options.url ?? 'https://example.test/api/ping',
    resourceType: () => options.resourceType ?? 'fetch',
    headers: () => options.headers ?? { accept: 'application/json' },
    postData: () => options.postData ?? null,
    redirectedFrom: () => options.redirectedFrom ?? null,
    failure: () => options.failure ?? null,
  } as unknown as Request;
}

function makeResponse(
  request: Request,
  options: {
    status?: number;
    statusText?: string;
    headers?: Record<string, string>;
    body?: Buffer;
  } = {}
): Response {
  return {
    request: () => request,
    status: () => options.status ?? 200,
    statusText: () => options.statusText ?? 'OK',
    headers: () => options.headers ?? { 'content-type': 'application/json; charset=utf-8' },
    body: async () => options.body ?? Buffer.from('{"ok":true}'),
  } as unknown as Response;
}

describe('NetworkCollector', () => {
  it('未知长度及压缩响应按需读取，大 body 不通过已完成的 Promise 驻留', async () => {
    const { page, emitter } = fakePage();
    const collector = new NetworkCollector(page);
    const request = makeRequest();
    const response = makeResponse(request, { body: Buffer.alloc(600 * 1024) });
    const read = vi.spyOn(response, 'body');
    emitter.emit('request', request);
    emitter.emit('response', response);
    expect(read).not.toHaveBeenCalled();
    const store = tempStore();
    await Promise.all([collector.getDetail(1, store), collector.getDetail(1, store)]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(collector.getById(1)).toMatchObject({ bodyBuffer: null, bodyPromise: null });
    const compressed = makeRequest();
    const zipped = makeResponse(compressed, {
      headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': '42' },
    });
    const unzip = vi.spyOn(zipped, 'body');
    emitter.emit('request', compressed);
    emitter.emit('response', zipped);
    expect(unzip).not.toHaveBeenCalled();
    collector.dispose();
  });

  it('每页预取与已缓存响应合计受限，淘汰旧条目后可重新使用预算', async () => {
    const { page, emitter } = fakePage();
    const collector = new NetworkCollector(page, 17);
    const size = 512 * 1024;
    const send = () => {
      const req = makeRequest();
      const response = makeResponse(req, {
        headers: { 'content-type': 'text/plain', 'content-length': String(size) }, body: Buffer.alloc(size),
      });
      const read = vi.spyOn(response, 'body');
      emitter.emit('request', req);
      emitter.emit('response', response);
      return read;
    };
    for (let i = 0; i < 16; i++) expect(send()).toHaveBeenCalledOnce();
    expect(send()).not.toHaveBeenCalled();
    await Promise.all(collector.getData().map((item) => item.bodyPromise));
    expect(collector.getData().reduce((sum, item) => sum + (item.bodyBuffer?.length ?? 0), 0)).toBe(8 * 1024 * 1024);
    expect(send()).toHaveBeenCalledOnce();
    const late = collector.getById(18)!;
    collector.dispose();
    await late.bodyPromise;
    expect(late.bodyBuffer).toBeNull();
  });

  it('列表返回紧凑摘要，详情返回请求/响应头、POST 数据与内联响应体', async () => {
    const { page, emitter } = fakePage();
    const collector = new NetworkCollector(page);
    const request = makeRequest({
      method: 'POST',
      postData: '{"a":1}',
      headers: { 'content-type': 'application/json', 'x-test': '1' },
    });
    emitter.emit('request', request);
    emitter.emit(
      'response',
      makeResponse(request, {
        headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': '11' },
      })
    );
    emitter.emit('requestfinished', request);

    const listed = collector.list({ pageIdx: 0, pageSize: 20 });
    expect(listed.total).toBe(1);
    expect(listed.requests[0]).toMatchObject({
      id: 1,
      method: 'POST',
      url: 'https://example.test/api/ping',
      resourceType: 'fetch',
      status: 200,
      statusText: 'OK',
      ok: true,
      failed: false,
      failure: null,
      mimeType: 'application/json',
      size: 11,
      finished: true,
    });
    expect(typeof listed.requests[0]!.startedAt).toBe('string');
    expect(typeof listed.requests[0]!.durationMs).toBe('number');

    const detail = await collector.getDetail(1, tempStore());
    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({
      id: 1,
      redirectedFromId: null,
      requestHeaders: { 'content-type': 'application/json', 'x-test': '1' },
      responseHeaders: { 'content-type': 'application/json; charset=utf-8', 'content-length': '11' },
      postData: '{"a":1}',
      body: { size: 11, mimeType: 'application/json', text: '{"ok":true}' },
    });
    collector.dispose();
  });

  it('支持方法/资源类型/失败/URL 过滤、分页，并记录重定向与网络失败', async () => {
    const { page, emitter } = fakePage();
    const collector = new NetworkCollector(page);
    const ok = makeRequest({ url: 'https://example.test/api/ok', resourceType: 'xhr' });
    emitter.emit('request', ok);
    emitter.emit('response', makeResponse(ok));
    emitter.emit('requestfinished', ok);

    const redirected = makeRequest({
      url: 'https://example.test/api/moved',
      resourceType: 'xhr',
      redirectedFrom: ok,
    });
    emitter.emit('request', redirected);
    emitter.emit('response', makeResponse(redirected, { status: 302, statusText: 'Found' }));
    emitter.emit('requestfinished', redirected);

    const failed = makeRequest({
      method: 'POST',
      url: 'https://example.test/api/fail',
      resourceType: 'xhr',
      failure: { errorText: 'net::ERR_FAILED' },
    });
    emitter.emit('request', failed);
    emitter.emit('requestfailed', failed);

    const missing = makeRequest({ url: 'https://example.test/missing.css', resourceType: 'stylesheet' });
    emitter.emit('request', missing);
    emitter.emit(
      'response',
      makeResponse(missing, {
        status: 404,
        statusText: 'Not Found',
        headers: { 'content-type': 'text/css; charset=utf-8' },
        body: Buffer.from('not found'),
      })
    );
    emitter.emit('requestfinished', missing);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const all = collector.list({ pageIdx: 0, pageSize: 20 });
    expect(all.total).toBe(4);
    expect(all.requests.map((item) => item.id)).toEqual([1, 2, 3, 4]);
    expect(all.requests[1]).toMatchObject({ status: 302, ok: false, failed: false });
    expect(all.requests[2]).toMatchObject({ failed: true, ok: false, failure: 'net::ERR_FAILED', finished: true });
    expect(all.requests[3]).toMatchObject({ status: 404, failed: true, ok: false, statusText: 'Not Found' });

    expect(collector.list({ resourceTypes: ['STYLESHEET'], pageIdx: 0, pageSize: 20 }).requests.map((item) => item.id)).toEqual([4]);
    expect(collector.list({ methods: ['post'], pageIdx: 0, pageSize: 20 }).requests.map((item) => item.id)).toEqual([3]);
    expect(collector.list({ onlyFailed: true, pageIdx: 0, pageSize: 20 }).requests.map((item) => item.id)).toEqual([3, 4]);
    expect(collector.list({ urlContains: 'MISSING', pageIdx: 0, pageSize: 20 }).requests.map((item) => item.id)).toEqual([4]);
    const paged = collector.list({ pageIdx: 1, pageSize: 2 });
    expect(paged.total).toBe(4);
    expect(paged.requests.map((item) => item.id)).toEqual([3, 4]);

    const failedDetail = await collector.getDetail(3, tempStore());
    expect(failedDetail).toMatchObject({ failure: 'net::ERR_FAILED', body: null, postData: null });
    expect((await collector.getDetail(2, tempStore()))?.redirectedFromId).toBe(1);
    expect(await collector.getDetail(999, tempStore())).toBeNull();
    collector.dispose();
    emitter.emit('request', makeRequest());
    expect(collector.getData()).toEqual([]);
  });

  it('文本响应体超过内联阈值时保存文件并返回预览与 filePath', async () => {
    const { page, emitter } = fakePage();
    const collector = new NetworkCollector(page);
    const store = tempStore();
    const bodyText = 'x'.repeat(12_000);
    const request = makeRequest({ url: 'https://example.test/api/large', resourceType: 'xhr' });
    emitter.emit('request', request);
    emitter.emit(
      'response',
      makeResponse(request, {
        headers: { 'content-type': 'application/json', 'content-length': String(bodyText.length) },
        body: Buffer.from(bodyText, 'utf8'),
      })
    );
    emitter.emit('requestfinished', request);

    const detail = await collector.getDetail(1, store);
    expect(detail?.body).toMatchObject({
      size: 12_000,
      mimeType: 'application/json',
      truncated: true,
      preview: 'x'.repeat(2000),
    });
    const filePath = detail?.body?.filePath;
    expect(typeof filePath).toBe('string');
    expect(filePath!.startsWith(store.directory)).toBe(true);
    expect(existsSync(filePath!)).toBe(true);
    expect(statSync(filePath!).size).toBe(12_000);
    expect(readFileSync(filePath!, 'utf8')).toBe(bodyText);
    expect(detail?.body?.text).toBeUndefined();
    collector.dispose();
  });

  it('McpPage 暴露列表/详情工具方法，未知 id 返回 NETWORK_REQUEST_NOT_FOUND', async () => {
    const { page, emitter } = fakePage();
    const mcpPage = new McpPage({
      id: 1,
      page,
      context: {} as BrowserContext,
      contextKey: '__default__',
      target: 'browser',
      electronMode: null,
      frontend: 'desktop',
      viewport: { width: 1280, height: 720 },
      device: null,
      deviceProfile: null,
      allowInsecure: false,
    });
    const request = makeRequest({ url: 'https://example.test/api/mcp' });
    emitter.emit('request', request);
    emitter.emit('response', makeResponse(request));
    emitter.emit('requestfinished', request);

    const listed = await mcpPage.listNetworkRequests({ resourceTypes: ['fetch'] });
    expect(listed.total).toBe(1);
    const id = (listed.requests as Array<{ id: number }>)[0]!.id;
    const detail = await mcpPage.getNetworkRequest({ id });
    expect(detail).toMatchObject({ ok: true, pageId: 1, request: { id, status: 200 } });
    await expect(mcpPage.getNetworkRequest({ id: 999 })).rejects.toMatchObject({
      code: 'NETWORK_REQUEST_NOT_FOUND',
    });
    await mcpPage.dispose();
  });
});
