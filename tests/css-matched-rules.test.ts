/** get_css_styles 匹配规则：来源/行号、声明过滤、var() resolved、继承链深度、分页与 shadow 回退。 */
import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext, ElementHandle, Page } from 'playwright-core';
import { McpPage } from '../src/McpPage.ts';
import { substituteCssVariables } from '../src/page/CssInspector.ts';
import type { StyleBox } from '../src/utils/geometry.ts';

const HOST_BOX: StyleBox = { x: 0, y: 0, width: 40, height: 24, top: 0, right: 40, bottom: 24, left: 0 };

function scriptResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag: 'button',
    id: 'btn',
    className: 'b3-button',
    computed: { display: 'block', visibility: 'visible', opacity: '1', color: 'rgb(1, 2, 3)' },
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
  vars?: Record<string, string>;
  script?: Record<string, unknown>;
  domPseudoElements?: Array<{ pseudoType: string; backendNodeId: number }>;
  quads?: number[][];
  sheetHeader?: typeof SHEET_HEADER;
  querySelectorZero?: boolean;
} = {}) {
  const listeners = new Map<string, (payload: unknown) => void>();
  const matched = options.matched ?? matchedStylesFixture();
  const send = vi.fn(async (method: string) => {
    if (method === 'DOM.enable' || method === 'CSS.enable') {
      if (method === 'CSS.enable' && options.sheetHeader !== undefined) {
        listeners.get('CSS.styleSheetAdded')?.({ header: options.sheetHeader });
      }
      return {};
    }
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelector') return { nodeId: options.querySelectorZero ? 0 : 2 };
    if (method === 'Runtime.evaluate') return { result: { objectId: 'arr-1' } };
    if (method === 'Runtime.getProperties') return { result: [{ name: '0', value: { objectId: 'el-1' } }] };
    if (method === 'DOM.requestNode') return { nodeId: 77 };
    if (method === 'Runtime.releaseObject' || method === 'Runtime.releaseObjectGroup') return {};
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
    elementHandle: async () => ({ dispose: async () => undefined }) as unknown as ElementHandle,
    evaluate: async (fn: unknown, payload: unknown) => {
      if (payload && typeof payload === 'object' && Array.isArray((payload as { properties?: unknown }).properties)) {
        return options.vars ?? { '--b3-theme-primary': '#123456' };
      }
      void fn;
      return script;
    },
  };
  const page = {
    locator: () => locator,
    on: () => page,
    off: () => page,
    evaluate: async () => undefined,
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

  it('返回规则来源/行号、过滤展开声明，resolved 是该声明 var() 值，不输出近似 active', async () => {
    const { mcpPage } = setup({
      sheetHeader: SHEET_HEADER,
      vars: { '--b3-theme-primary': '#123456' },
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

    // 高优先级候选（line 21）在前；非 var 声明不带 resolved。
    expect(rules[0]).toMatchObject({
      selector: '.b3-button',
      source: 'theme.css',
      url: SHEET_HEADER.sourceURL,
      line: 21,
      media: ['(prefers-color-scheme: dark)'],
    });
    expect(rules[0]!.declarations).toEqual([{ property: 'color', value: 'red', important: true }]);
    expect(rules[1]).toMatchObject({ line: 10 });
    expect(rules[1]!.declarations).toEqual([
      { property: 'color', value: 'var(--b3-theme-primary)', resolved: '#123456' },
      { property: 'padding', value: '4px' },
    ]);
    for (const rule of rules) {
      for (const decl of rule.declarations as Array<Record<string, unknown>>) {
        expect(decl).not.toHaveProperty('active');
      }
    }

    const inherited = result.inheritedRules as Array<Record<string, unknown>>;
    expect(inherited).toHaveLength(1);
    expect(inherited[0]).toMatchObject({
      selector: 'body',
      line: 2,
      inheritedDepth: 1,
      declarations: [{ property: 'color', value: 'var(--b3-theme-primary)', resolved: '#123456' }],
    });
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
    expect((result.matchedRules as Array<Record<string, unknown>>)[0]!.line).toBe(10);
    expect(result.inheritedRulesTotal).toBe(1);
    expect(result.inheritedRules).toEqual([]);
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
    expect(rules.find((rule) => rule.source === 'user-agent')).toMatchObject({
      selector: 'button',
      line: null,
      origin: 'user-agent',
    });
  });

  it('传 pseudo 时返回伪元素规则，继承列表含 isHost/inheritedDepth:0 宿主并从 1 起算祖先', async () => {
    const pseudoRule = {
      rule: {
        styleSheetId: 'sheet-1',
        origin: 'regular',
        selectorList: { text: '.b3-button::after' },
        style: {
          range: { startLine: 29, startColumn: 0, endLine: 29, endColumn: 30 },
          cssProperties: [
            { name: 'content', value: "''", implicit: false, text: "content: '';" },
            { name: 'color', value: 'green', implicit: false, text: 'color: green;' },
          ],
        },
        media: [],
      },
      matchingSelectors: [0],
    };
    const fixture = matchedStylesFixture();
    const { mcpPage } = setup({
      sheetHeader: SHEET_HEADER,
      domPseudoElements: [{ pseudoType: 'after', backendNodeId: 9 }],
      script: scriptResult({ pseudo: 'after', pseudoGenerated: true }),
      matched: {
        inlineStyle: fixture.inlineStyle,
        matchedCSSRules: fixture.matchedCSSRules,
        pseudoElements: [{ pseudoType: 'after', matches: [pseudoRule] }],
        inherited: fixture.inherited,
      },
    });
    const result = await mcpPage.getCssStyles({
      selector: '.b3-button',
      pseudo: 'after',
      includeMatchedRules: true,
      includeInherited: true,
    });
    const rules = result.matchedRules as Array<Record<string, unknown>>;
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ selector: '.b3-button::after', line: 30 });
    expect(rules[0]!.declarations).toEqual([
      { property: 'content', value: "''" },
      { property: 'color', value: 'green' },
    ]);
    const inherited = result.inheritedRules as Array<Record<string, unknown>>;
    expect(inherited[0]).toMatchObject({ inheritedDepth: 0, isHost: true });
    expect(inherited.find((rule) => rule.isHost === true && rule.selector === '(inline style)')).toMatchObject({
      inheritedDepth: 0,
    });
    expect(inherited.find((rule) => rule.selector === 'body')).toMatchObject({ inheritedDepth: 1 });
  });

  it('selector 在 shadow DOM 导致 DOM.querySelector 返回 0 时回退句柄桥接解析 nodeId', async () => {
    const { mcpPage, send } = setup({
      sheetHeader: SHEET_HEADER,
      querySelectorZero: true,
    });
    const result = await mcpPage.getCssStyles({
      selector: '.in-shadow',
      includeMatchedRules: true,
    });
    expect(send).toHaveBeenCalledWith('DOM.requestNode', { objectId: 'el-1' });
    expect(send).toHaveBeenCalledWith('CSS.getMatchedStylesForNode', { nodeId: 77 });
    expect(result.matchedRulesTotal).toBe(2);
  });
});

describe('substituteCssVariables', () => {
  it('支持嵌套 var、fallback 和字符串/逗号', () => {
    const vars = { '--brand': '#ff0000', '--other': '10px' };
    expect(substituteCssVariables('var(--brand)', vars)).toBe('#ff0000');
    expect(substituteCssVariables('var(--missing, var(--brand, blue))', vars)).toBe('#ff0000');
    expect(substituteCssVariables('1px solid var(--brand)', vars)).toBe('1px solid #ff0000');
    expect(substituteCssVariables('var(--missing)', vars)).toBeUndefined();
    expect(substituteCssVariables('4px', vars)).toBeUndefined();
  });
});
