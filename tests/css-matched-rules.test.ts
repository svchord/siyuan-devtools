/** get_css_styles 匹配规则：来源/行号、声明过滤与 active/resolved、继承链、分页与伪元素。 */
import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import { McpPage } from '../src/McpPage.ts';
import type { StyleBox } from '../src/utils/geometry.ts';

const HOST_BOX: StyleBox = { x: 0, y: 0, width: 40, height: 24, top: 0, right: 40, bottom: 24, left: 0 };

function scriptResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag: 'button',
    id: 'btn',
    className: 'b3-button',
    computed: { display: 'block', visibility: 'visible', color: 'rgb(1, 2, 3)' },
    inline: { color: 'blue' },
    customProperties: {},
    missingCustomProperties: [],
    box: HOST_BOX,
    visible: true,
    pseudo: null,
    ...overrides,
  };
}

const SHEET_HEADER = {
  styleSheetId: 'sheet-1',
  sourceURL: 'https://siyuan.test/stage/themes/theme.css?x=1',
  origin: 'regular',
  isInline: false,
  startLine: 0,
};

function matchedStylesFixture() {
  return {
    inlineStyle: {
      cssProperties: [
        {
          name: 'color',
          value: 'blue',
          implicit: false,
          text: 'color: blue;',
          range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 12 },
        },
      ],
    },
    matchedCSSRules: [
      {
        rule: {
          origin: 'user-agent',
          selectorList: { text: 'button' },
          style: { cssProperties: [{ name: 'color', value: 'black' }] },
          media: [],
        },
        matchingSelectors: [0],
      },
      {
        rule: {
          styleSheetId: 'sheet-1',
          origin: 'regular',
          selectorList: { text: '.b3-button' },
          style: {
            range: { startLine: 9, startColumn: 0, endLine: 9, endColumn: 40 },
            cssProperties: [
              {
                name: 'color',
                value: 'var(--b3-theme-primary)',
                implicit: false,
                text: 'color: var(--b3-theme-primary);',
                range: { startLine: 9, startColumn: 2, endLine: 9, endColumn: 33 },
              },
              {
                name: 'padding',
                value: '4px',
                implicit: false,
                text: 'padding: 4px;',
                range: { startLine: 9, startColumn: 33, endLine: 9, endColumn: 46 },
              },
              // CDP 在后面附带的展开 longhand：必须过滤掉。
              { name: 'color', value: 'var(--b3-theme-primary)' },
              { name: 'padding-top', value: '4px' },
            ],
          },
          media: [],
        },
        matchingSelectors: [0],
      },
      {
        rule: {
          styleSheetId: 'sheet-1',
          origin: 'regular',
          selectorList: { text: '.b3-button' },
          style: {
            range: { startLine: 20, startColumn: 0, endLine: 20, endColumn: 30 },
            cssProperties: [
              {
                name: 'color',
                value: 'red !important',
                important: true,
                implicit: false,
                text: 'color: red !important',
                range: { startLine: 20, startColumn: 2, endLine: 20, endColumn: 22 },
              },
            ],
          },
          media: [{ text: '(prefers-color-scheme: dark)' }],
        },
        matchingSelectors: [0],
      },
    ],
    inherited: [
      {
        matchedCSSRules: [
          {
            rule: {
              styleSheetId: 'sheet-1',
              origin: 'regular',
              selectorList: { text: 'body' },
              style: {
                range: { startLine: 1, startColumn: 0, endLine: 1, endColumn: 20 },
                cssProperties: [
                  {
                    name: 'color',
                    value: 'var(--b3-theme-primary)',
                    implicit: false,
                    text: 'color: var(--b3-theme-primary)',
                    range: { startLine: 1, startColumn: 2, endLine: 1, endColumn: 15 },
                  },
                ],
              },
              media: [],
            },
            matchingSelectors: [0],
          },
        ],
      },
    ],
  };
}

function setup(options: {
  matched?: unknown;
  computed?: Record<string, string>;
  script?: Record<string, unknown>;
  domPseudoElements?: Array<{ pseudoType: string; backendNodeId: number }>;
  quads?: number[][];
  sheetHeader?: typeof SHEET_HEADER;
} = {}) {
  const listeners = new Map<string, (payload: unknown) => void>();
  const matched = options.matched ?? matchedStylesFixture();
  const send = vi.fn(async (method: string) => {
    if (method === 'DOM.enable') return {};
    if (method === 'CSS.enable') {
      if (options.sheetHeader !== undefined) {
        listeners.get('CSS.styleSheetAdded')?.({ header: options.sheetHeader });
      }
      return {};
    }
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelector') return { nodeId: 2 };
    if (method === 'DOM.describeNode') return { node: { pseudoElements: options.domPseudoElements ?? [] } };
    if (method === 'DOM.getContentQuads') return { quads: options.quads ?? [[0, 0, 10, 0, 10, 10, 0, 10]] };
    if (method === 'CSS.getMatchedStylesForNode') return matched;
    throw new Error(`unexpected CDP method: ${method}`);
  });
  const detach = vi.fn(async () => undefined);
  const cdp = {
    send,
    detach,
    on: (event: string, listener: (payload: unknown) => void) => {
      listeners.set(event, listener);
    },
    off: (event: string) => {
      listeners.delete(event);
    },
  };
  const newCDPSession = vi.fn(async () => cdp);
  const script = options.script ?? scriptResult();
  const locator = {
    count: async () => 1,
    evaluate: async (fn: unknown, payload: unknown) => {
      if (payload && typeof payload === 'object' && Array.isArray((payload as { properties?: unknown }).properties)) {
        return options.computed ?? {};
      }
      void fn;
      return script;
    },
  };
  const page = {
    locator: () => locator,
    on: () => page,
    off: () => page,
    mainFrame: () => ({}),
    context: () => ({ newCDPSession }),
  };
  const mcpPage = new McpPage({
    id: 1,
    page: page as unknown as Page,
    context: {} as BrowserContext,
    contextKey: '__default__',
    target: 'browser',
    electronMode: null,
    frontend: 'desktop',
    viewport: { width: 1280, height: 720 },
    device: null,
    deviceProfile: null,
    theme: null,
    density: null,
    allowInsecure: false,
  });
  return { mcpPage, send, newCDPSession };
}

describe('McpPage.getCssStyles matched rules', () => {
  it('默认不创建 CDP 会话，也不返回规则字段', async () => {
    const { mcpPage, newCDPSession } = setup();
    const result = await mcpPage.getCssStyles({ selector: '.b3-button' });
    expect(result.matchedRules).toBeUndefined();
    expect(result.inheritedRules).toBeUndefined();
    expect(result.pageIdx).toBeUndefined();
    expect(newCDPSession).not.toHaveBeenCalled();
  });

  it('返回规则来源/行号、过滤展开声明，并标记 active 与 resolved', async () => {
    const { mcpPage } = setup({
      sheetHeader: SHEET_HEADER,
      computed: { color: 'rgb(255, 0, 0)', padding: '4px' },
    });
    const result = await mcpPage.getCssStyles({
      selector: '.b3-button',
      includeMatchedRules: true,
      includeInherited: true,
      pageSize: 10,
      pageIdx: 0,
    });
    const rules = result.matchedRules as Array<Record<string, unknown>>;
    expect(result.matchedRulesTotal).toBe(2);
    expect(result.inheritedRulesTotal).toBe(1);
    expect(result.pageIdx).toBe(0);
    expect(result.pageSize).toBe(10);
    expect(rules).toHaveLength(2);

    expect(rules[0]).toMatchObject({
      selector: '.b3-button',
      source: 'theme.css',
      url: SHEET_HEADER.sourceURL,
      line: 10,
      origin: 'regular',
      declarations: [
        {
          property: 'color',
          value: 'var(--b3-theme-primary)',
          active: false,
          resolved: 'rgb(255, 0, 0)',
        },
        { property: 'padding', value: '4px', active: true, resolved: '4px' },
      ],
    });
    expect(rules[1]).toMatchObject({
      selector: '.b3-button',
      source: 'theme.css',
      line: 21,
      media: ['(prefers-color-scheme: dark)'],
      declarations: [
        {
          property: 'color',
          value: 'red !important',
          important: true,
          active: true,
          resolved: 'rgb(255, 0, 0)',
        },
      ],
    });
    const inherited = result.inheritedRules as Array<Record<string, unknown>>;
    expect(inherited).toHaveLength(1);
    expect(inherited[0]).toMatchObject({
      selector: 'body',
      source: 'theme.css',
      line: 2,
      inheritedDepth: 1,
      declarations: [{ property: 'color', value: 'var(--b3-theme-primary)', active: true }],
    });
    expect((inherited[0]!.declarations as Array<Record<string, unknown>>)[0]!.resolved).toBeUndefined();
  });

  it('按 pageIdx/pageSize 分页且 total 保持过滤后的总数', async () => {
    const { mcpPage } = setup({ sheetHeader: SHEET_HEADER });
    const result = await mcpPage.getCssStyles({
      selector: '.b3-button',
      includeMatchedRules: true,
      includeInherited: true,
      pageSize: 1,
      pageIdx: 1,
    });
    expect(result.matchedRulesTotal).toBe(2);
    expect(result.matchedRules as unknown[]).toHaveLength(1);
    expect((result.matchedRules as Array<Record<string, unknown>>)[0]!.line).toBe(21);
    expect(result.inheritedRulesTotal).toBe(1);
    expect(result.inheritedRules as unknown[]).toEqual([]);
  });

  it('includeUserAgentRules=true 时才返回 user-agent 规则', async () => {
    const { mcpPage } = setup({ sheetHeader: SHEET_HEADER });
    const result = await mcpPage.getCssStyles({
      selector: '.b3-button',
      includeMatchedRules: true,
      includeUserAgentRules: true,
    });
    const rules = result.matchedRules as Array<Record<string, unknown>>;
    expect(result.matchedRulesTotal).toBe(3);
    expect(rules[0]).toMatchObject({
      selector: 'button',
      source: 'user-agent',
      line: null,
      origin: 'user-agent',
    });
  });

  it('传 pseudo 时返回伪元素规则而不是宿主规则', async () => {
    const pseudoRule = {
      rule: {
        styleSheetId: 'sheet-1',
        origin: 'regular',
        selectorList: { text: '.b3-button::after' },
        style: {
          range: { startLine: 29, startColumn: 0, endLine: 29, endColumn: 30 },
          cssProperties: [
            {
              name: 'content',
              value: "''",
              implicit: false,
              text: "content: '';",
              range: { startLine: 29, startColumn: 2, endLine: 29, endColumn: 14 },
            },
            {
              name: 'color',
              value: 'green',
              implicit: false,
              text: 'color: green;',
              range: { startLine: 29, startColumn: 14, endLine: 29, endColumn: 27 },
            },
          ],
        },
        media: [],
      },
      matchingSelectors: [0],
    };
    const { mcpPage } = setup({
      sheetHeader: SHEET_HEADER,
      computed: { color: 'rgb(0, 128, 0)' },
      domPseudoElements: [{ pseudoType: 'after', backendNodeId: 9 }],
      script: scriptResult({
        pseudo: 'after',
        pseudoGenerated: true,
        box: { x: 10, y: 10, width: 10, height: 10, top: 10, right: 20, bottom: 20, left: 10 },
      }),
      matched: {
        inlineStyle: matchedStylesFixture().inlineStyle,
        matchedCSSRules: matchedStylesFixture().matchedCSSRules,
        pseudoElements: [{ pseudoType: 'after', matches: [pseudoRule] }],
        inherited: [],
      },
    });
    const result = await mcpPage.getCssStyles({
      selector: '.b3-button',
      pseudo: 'after',
      includeMatchedRules: true,
      computedProperties: ['content'],
    });
    const rules = result.matchedRules as Array<Record<string, unknown>>;
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ selector: '.b3-button::after', line: 30 });
    expect(rules[0]!.declarations).toEqual([
      { property: 'content', value: "''", active: true },
      { property: 'color', value: 'green', active: true, resolved: 'rgb(0, 128, 0)' },
    ]);
  });
});