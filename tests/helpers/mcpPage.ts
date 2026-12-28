/** McpPage 测试构造 helper：每次生成独立默认配置，调用方只覆盖场景特有字段。 */
import type { BrowserContext, Page } from 'playwright-core';
import { McpPage, type McpPageOptions } from '../../src/McpPage.ts';

export function makeMcpPage(page: Page, overrides: Partial<McpPageOptions> = {}): McpPage {
  return new McpPage({
    id: 1,
    page,
    context: {} as BrowserContext,
    contextKey: null,
    target: 'browser',
    electronMode: null,
    frontend: 'app',
    viewport: { width: 1280, height: 800 },
    device: null,
    deviceProfile: null,
    allowInsecure: false,
    ...overrides,
  });
}
