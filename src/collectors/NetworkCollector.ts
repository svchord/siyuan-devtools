/** 页面网络请求收集器：列表只保留紧凑摘要，详情再按需读取响应体并可落盘为临时 artifact。 */
import type { Page, Request, Response } from 'playwright-core';
import { defaultArtifactStore, type ArtifactStore } from '../ArtifactStore.ts';
import type { NetworkRequestDetail, NetworkRequestSummary, NetworkResponseBody } from '../types.ts';
import { describeError } from '../utils/errors.ts';
import { PageCollector } from './PageCollector.ts';

const NETWORK_BODY_CACHE_BYTES = 8 * 1024 * 1024;
const NETWORK_AUTO_CAPTURE_BYTES = 512 * 1024;
const NETWORK_BODY_INLINE_BYTES = 8 * 1024;
const NETWORK_BODY_PREVIEW_CHARS = 2000;

interface NetworkItem {
  id: number;
  request: Request;
  response: Response | null;
  method: string;
  url: string;
  resourceType: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  status: number | null;
  statusText: string | null;
  failure: string | null;
  startedAt: number;
  finishedAt: number | null;
  finished: boolean;
  redirectedFromId: number | null;
  bodyBuffer: Buffer | null;
  bodyPromise: Promise<Buffer | null> | null;
  bodyError: string | null;
}

export interface NetworkListOptions {
  resourceTypes?: string[] | undefined;
  methods?: string[] | undefined;
  onlyFailed?: boolean | undefined;
  urlContains?: string | undefined;
  pageIdx: number;
  pageSize: number;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

function mimeTypeOf(headers: Record<string, string>): string | null {
  const raw = headerValue(headers, 'content-type');
  if (!raw) return null;
  const mime = raw.split(';')[0]?.trim();
  return mime || null;
}

function contentLengthOf(headers: Record<string, string>): number | null {
  const raw = headerValue(headers, 'content-length');
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function isTextMime(mime: string | null): boolean {
  if (!mime) return false;
  return /^(text\/|application\/(json|xml|javascript|x-javascript|ecmascript|x-www-form-urlencoded|graphql|yaml|x-yaml)|image\/svg\+xml)/i.test(
    mime
  );
}

function isFailed(item: NetworkItem): boolean {
  return item.failure !== null || (item.status !== null && item.status >= 400);
}

function extensionFor(mimeType: string | null, resourceType: string): string {
  const mime = (mimeType ?? '').toLowerCase();
  if (mime.includes('json')) return '.json';
  if (mime.includes('html')) return '.html';
  if (mime.includes('css')) return '.css';
  if (mime.includes('javascript') || mime.includes('ecmascript')) return '.js';
  if (mime.includes('xml')) return '.xml';
  if (mime.includes('svg')) return '.svg';
  if (mime.includes('plain')) return '.txt';
  if (mime.startsWith('image/')) {
    const subtype = mime.slice(6).split('+')[0];
    if (subtype) return `.${subtype.replace('jpeg', 'jpg')}`;
  }
  if (mime.includes('woff2')) return '.woff2';
  if (mime.includes('woff')) return '.woff';
  if (mime.includes('font')) return '.font';
  if (resourceType === 'stylesheet') return '.css';
  if (resourceType === 'script') return '.js';
  if (resourceType === 'document') return '.html';
  return '.bin';
}

async function buildResponseBody(
  item: NetworkItem,
  buffer: Buffer,
  artifacts: ArtifactStore
): Promise<NetworkResponseBody> {
  const mimeType = mimeTypeOf(item.responseHeaders);
  if (buffer.length === 0) return { size: 0, mimeType };
  const textish = mimeType
    ? isTextMime(mimeType)
    : !['image', 'font', 'media'].includes(item.resourceType);
  if (!textish) {
    const saved = await artifacts.saveBuffer(buffer, {
      extension: extensionFor(mimeType, item.resourceType),
      prefix: `network-${item.id}`,
    });
    return { size: buffer.length, mimeType, filePath: saved.filePath };
  }
  const text = buffer.toString('utf8');
  if (buffer.length > NETWORK_BODY_INLINE_BYTES || text.length > NETWORK_BODY_INLINE_BYTES) {
    const saved = await artifacts.saveBuffer(buffer, {
      extension: extensionFor(mimeType, item.resourceType),
      prefix: `network-${item.id}`,
    });
    return {
      size: buffer.length,
      mimeType,
      preview: text.slice(0, NETWORK_BODY_PREVIEW_CHARS),
      truncated: true,
      filePath: saved.filePath,
    };
  }
  return { size: buffer.length, mimeType, text };
}

/** 收集 request/response/requestfailed/requestfinished；跨导航保留最近 maxItems 条，ID 单调递增。 */
export class NetworkCollector extends PageCollector<NetworkItem> {
  private readonly byRequest = new WeakMap<Request, NetworkItem>();
  private nextId = 1;
  private cachedBytes = 0;
  private pendingBytes = 0;

  private release(item: NetworkItem): void {
    this.byRequest.delete(item.request);
    this.cachedBytes -= item.bodyBuffer?.length ?? 0;
    item.bodyBuffer = null;
  }

  private readonly onRequest = (request: Request): void => {
    const redirectedFrom = request.redirectedFrom();
    const previous = redirectedFrom ? this.byRequest.get(redirectedFrom) : undefined;
    let requestHeaders: Record<string, string> = {};
    try {
      requestHeaders = { ...request.headers() };
    } catch {
      requestHeaders = {};
    }
    const item: NetworkItem = {
      id: this.nextId++,
      request,
      response: null,
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType(),
      requestHeaders,
      responseHeaders: {},
      status: null,
      statusText: null,
      failure: null,
      startedAt: Date.now(),
      finishedAt: null,
      finished: false,
      redirectedFromId: previous?.id ?? null,
      bodyBuffer: null,
      bodyPromise: null,
      bodyError: null,
    };
    if (this.items.length >= this.maxItems && this.items[0]) this.release(this.items[0]);
    this.byRequest.set(request, item);
    this.push(item);
  };

  private readonly onResponse = (response: Response): void => {
    const item = this.byRequest.get(response.request());
    if (!item) return;
    item.response = response;
    try {
      item.status = response.status();
      item.statusText = response.statusText();
      item.responseHeaders = { ...response.headers() };
    } catch {
      // 响应对象异常时保留已有字段。
    }
    const mime = mimeTypeOf(item.responseHeaders);
    const length = contentLengthOf(item.responseHeaders);
    // 只预取有明确未压缩长度的小文本，并把在途请求计入预算。
    if (isTextMime(mime) && length !== null && length > 0 && length <= NETWORK_AUTO_CAPTURE_BYTES &&
        !headerValue(item.responseHeaders, 'content-encoding') &&
        this.cachedBytes + this.pendingBytes + length <= NETWORK_BODY_CACHE_BYTES) {
      this.pendingBytes += length;
      void this.loadBody(item).finally(() => { this.pendingBytes -= length; });
    }
  };

  private readonly onRequestFinished = (request: Request): void => {
    const item = this.byRequest.get(request);
    if (!item) return;
    item.finished = true;
    item.finishedAt = Date.now();
  };

  private readonly onRequestFailed = (request: Request): void => {
    const item = this.byRequest.get(request);
    if (!item) return;
    item.failure = request.failure()?.errorText ?? 'request failed';
    item.finished = true;
    item.finishedAt = Date.now();
  };

  constructor(page: Page, maxItems = 300) {
    super(page, { maxItems });
    page.on('request', this.onRequest);
    page.on('response', this.onResponse);
    page.on('requestfinished', this.onRequestFinished);
    page.on('requestfailed', this.onRequestFailed);
  }

  getById(id: number): NetworkItem | undefined {
    return this.items.find((item) => item.id === id);
  }

  private loadBody(item: NetworkItem): Promise<Buffer | null> {
    if (item.bodyBuffer !== null) return Promise.resolve(item.bodyBuffer);
    if (!item.response) return Promise.resolve(null);
    if (!item.bodyPromise) {
      const response = item.response;
      item.bodyPromise = response
        .body()
        .then((buffer) => {
          // 以实际字节数为准。已淘汰的请求即便稍后完成，也不能重新占用缓存。
          if (buffer.length <= NETWORK_AUTO_CAPTURE_BYTES &&
              this.cachedBytes + buffer.length <= NETWORK_BODY_CACHE_BYTES &&
              this.byRequest.has(item.request)) {
            item.bodyBuffer = buffer;
            this.cachedBytes += buffer.length;
          }
          return buffer;
        })
        .catch((cause: unknown) => {
          item.bodyError = describeError(cause);
          return null;
        })
        .finally(() => { item.bodyPromise = null; });
    }
    return item.bodyPromise;
  }

  private summary(item: NetworkItem): NetworkRequestSummary {
    const mimeType = mimeTypeOf(item.responseHeaders);
    const size = item.bodyBuffer !== null ? item.bodyBuffer.length : contentLengthOf(item.responseHeaders);
    const ok = item.failure === null && item.status !== null && item.status >= 200 && item.status < 300;
    return {
      id: item.id,
      method: item.method,
      url: item.url,
      resourceType: item.resourceType,
      status: item.status,
      statusText: item.statusText,
      ok,
      failed: isFailed(item),
      failure: item.failure,
      mimeType,
      size,
      startedAt: new Date(item.startedAt).toISOString(),
      durationMs: item.finishedAt !== null ? Math.max(0, item.finishedAt - item.startedAt) : null,
      finished: item.finished,
    };
  }

  list(options: NetworkListOptions): {
    requests: NetworkRequestSummary[];
    total: number;
    pageIdx: number;
    pageSize: number;
  } {
    const resourceTypes = new Set((options.resourceTypes ?? []).map((value) => value.toLowerCase()));
    const methods = new Set((options.methods ?? []).map((value) => value.toUpperCase()));
    const urlContains = options.urlContains?.toLowerCase();
    const filtered = this.items.filter((item) => {
      if (resourceTypes.size > 0 && !resourceTypes.has(item.resourceType.toLowerCase())) return false;
      if (methods.size > 0 && !methods.has(item.method.toUpperCase())) return false;
      if (options.onlyFailed && !isFailed(item)) return false;
      if (urlContains && !item.url.toLowerCase().includes(urlContains)) return false;
      return true;
    });
    const start = options.pageIdx * options.pageSize;
    return {
      requests: filtered.slice(start, start + options.pageSize).map((item) => this.summary(item)),
      total: filtered.length,
      pageIdx: options.pageIdx,
      pageSize: options.pageSize,
    };
  }

  async getDetail(id: number, artifacts: ArtifactStore = defaultArtifactStore): Promise<NetworkRequestDetail | null> {
    const item = this.getById(id);
    if (!item) return null;
    let buffer: Buffer | null = null;
    let bodyError: string | undefined;
    if (item.response) {
      buffer = await this.loadBody(item);
      if (buffer === null) bodyError = item.bodyError ?? '响应体不可用（可能已被浏览器释放）';
    }
    let body: NetworkResponseBody | null = null;
    if (buffer !== null) {
      try {
        body = await buildResponseBody(item, buffer, artifacts);
      } catch (cause) {
        bodyError = `保存响应体失败：${describeError(cause)}`;
      }
    }
    let postData: string | null = null;
    try {
      postData = item.request.postData();
    } catch {
      postData = null;
    }
    return {
      ...this.summary(item),
      redirectedFromId: item.redirectedFromId,
      requestHeaders: { ...item.requestHeaders },
      responseHeaders: { ...item.responseHeaders },
      postData,
      body,
      ...(bodyError ? { bodyError } : {}),
    };
  }

  override dispose(): void {
    this.page.off('request', this.onRequest);
    this.page.off('response', this.onResponse);
    this.page.off('requestfinished', this.onRequestFinished);
    this.page.off('requestfailed', this.onRequestFailed);
    for (const item of this.items) this.release(item);
    this.clear();
  }
}
