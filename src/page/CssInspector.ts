/** 计算样式、伪元素盒模型与 CSS 匹配规则/来源读取（需要 CDP）。 */
import type { CDPSession, Page } from 'playwright-core';
import { readComputedProperties, readElementStyles } from '../page-scripts/index.ts';
import type { CssStylesArgs, OperationOptions } from '../types.ts';
import { UserError, describeError } from '../utils/errors.ts';
import { boxFromQuads, type StyleBox } from '../utils/geometry.ts';
import type { ElementResolver } from './ElementResolver.ts';

const DEFAULT_STYLE_PROPERTIES = [
  'display',
  'position',
  'width',
  'height',
  'color',
  'background-color',
  'background-image',
  'opacity',
  'visibility',
  'z-index',
  'overflow',
  'border-radius',
  'font-size',
  'font-weight',
  'line-height',
  'padding',
  'margin',
  'box-shadow',
  'transform',
];

export interface CssRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

interface CssProperty {
  name: string;
  value: string;
  important?: boolean;
  implicit?: boolean;
  text?: string;
  range?: CssRange;
}

interface CssStyle {
  styleSheetId?: string;
  cssProperties?: CssProperty[];
  range?: CssRange;
}

interface CssSelector {
  text: string;
  range?: CssRange;
}

interface CssCondition {
  text?: string;
}

interface CssRule {
  styleSheetId?: string;
  selectorList?: { text?: string; selectors?: CssSelector[] };
  origin?: string;
  style?: CssStyle;
  media?: CssCondition[];
}

interface CssRuleMatch {
  rule?: CssRule;
  matchingSelectors?: number[];
}

interface CssInheritedEntry {
  inlineStyle?: CssStyle;
  matchedCSSRules?: CssRuleMatch[];
}

interface CssPseudoElement {
  pseudoType?: string;
  matches?: CssRuleMatch[];
}

interface CssMatchedStyles {
  inlineStyle?: CssStyle;
  matchedCSSRules?: CssRuleMatch[];
  pseudoElements?: CssPseudoElement[];
  inherited?: CssInheritedEntry[];
}

interface StyleSheetHeader {
  styleSheetId: string;
  sourceURL?: string;
  startLine?: number;
}

interface DeclRef {
  property: string;
  important: boolean;
  out: Record<string, unknown>;
}

interface RuleEntry {
  out: Record<string, unknown>;
  decls: DeclRef[];
  isInline: boolean;
}

interface RuleBuildOptions {
  includeUserAgent: boolean;
  headers: Map<string, StyleSheetHeader>;
  computed?: Record<string, string> | undefined;
}

function boxesClose(left: StyleBox, right: StyleBox): boolean {
  const tolerance = 0.5;
  return (
    Math.abs(left.x - right.x) <= tolerance &&
    Math.abs(left.y - right.y) <= tolerance &&
    Math.abs(left.width - right.width) <= tolerance &&
    Math.abs(left.height - right.height) <= tolerance
  );
}

function normalizePseudo(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.replace(/^::?/, '').toLowerCase();
  return trimmed || null;
}

function sourceLabel(url: string): string {
  if (!url) return '';
  if (/^(about:|data:|blob:)/.test(url)) return url.startsWith('data:') ? 'data:' : url;
  try {
    const parsed = new URL(url);
    const last = parsed.pathname.split('/').filter(Boolean).pop();
    return last || parsed.host;
  } catch {
    const parts = url.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? url;
  }
}

/**
 * 只返回作者真正写下的声明：CDP 会在显式声明后面再附一份展开后的 longhand（无 range/text），
 * 以及 UA 规则里大量 implicit 展开；过滤后才是主题 CSS 里写的真实规则。
 */
function authoredProperties(style: CssStyle | undefined): CssProperty[] {
  const props = style?.cssProperties ?? [];
  const explicit = props.filter((prop) => prop.range !== undefined || prop.text !== undefined);
  if (explicit.length > 0) return explicit;
  const seen = new Set<string>();
  const result: CssProperty[] = [];
  for (const prop of props) {
    if (prop.implicit) continue;
    const key = `${prop.name}\u0000${prop.value}\u0000${prop.important ? '1' : '0'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(prop);
  }
  return result;
}

function markActive(entries: RuleEntry[]): void {
  const normal = new Map<string, DeclRef>();
  const inlineNormal = new Map<string, DeclRef>();
  const important = new Map<string, DeclRef>();
  for (const entry of entries) {
    for (const decl of entry.decls) {
      if (decl.important) important.set(decl.property, decl);
      else if (entry.isInline) inlineNormal.set(decl.property, decl);
      else normal.set(decl.property, decl);
    }
  }
  const properties = new Set([...normal.keys(), ...inlineNormal.keys(), ...important.keys()]);
  for (const property of properties) {
    const winner = important.get(property) ?? inlineNormal.get(property) ?? normal.get(property);
    if (winner) winner.out.active = true;
  }
}

function buildRuleEntries(
  matches: CssRuleMatch[],
  inlineStyle: CssStyle | undefined,
  options: RuleBuildOptions
): RuleEntry[] {
  const entries: RuleEntry[] = [];
  for (const match of matches) {
    const rule = match.rule;
    if (!rule) continue;
    const origin = rule.origin ?? 'regular';
    if (!options.includeUserAgent && origin === 'user-agent') continue;
    const props = authoredProperties(rule.style);
    if (props.length === 0) continue;

    const header = rule.styleSheetId ? options.headers.get(rule.styleSheetId) : undefined;
    const rawUrl = header?.sourceURL ?? '';
    const source =
      origin === 'user-agent'
        ? 'user-agent'
        : rawUrl
          ? sourceLabel(rawUrl)
          : header
            ? 'inline <style>'
            : rule.styleSheetId
              ? `stylesheet:${rule.styleSheetId}`
              : 'inline style';
    const offsetLine = header?.startLine ?? 0;
    const selectorRange = rule.selectorList?.selectors?.[0]?.range;
    const ruleRange = rule.style?.range ?? selectorRange;
    const line = ruleRange ? offsetLine + ruleRange.startLine + 1 : null;
    const media = (rule.media ?? [])
      .map((item) => item.text)
      .filter((text): text is string => typeof text === 'string' && text.trim().length > 0);

    const decls: DeclRef[] = [];
    for (const prop of props) {
      const out: Record<string, unknown> = {
        property: prop.name,
        value: prop.value,
        active: false,
      };
      if (prop.important) out.important = true;
      const resolved = options.computed?.[prop.name];
      if (resolved !== undefined) out.resolved = resolved;
      decls.push({ property: prop.name, important: prop.important === true, out });
    }
    if (decls.length === 0) continue;

    const out: Record<string, unknown> = {
      selector: rule.selectorList?.text ?? '',
      source,
      line,
      origin,
      declarations: decls.map((decl) => decl.out),
    };
    if (rawUrl) out.url = rawUrl;
    if (media.length > 0) out.media = media;
    entries.push({ out, decls, isInline: false });
  }

  if (inlineStyle) {
    const props = authoredProperties(inlineStyle);
    if (props.length > 0) {
      const decls: DeclRef[] = [];
      for (const prop of props) {
        const out: Record<string, unknown> = {
          property: prop.name,
          value: prop.value,
          active: false,
        };
        if (prop.important) out.important = true;
        const resolved = options.computed?.[prop.name];
        if (resolved !== undefined) out.resolved = resolved;
        decls.push({ property: prop.name, important: prop.important === true, out });
      }
      entries.push({
        out: {
          selector: '(inline style)',
          source: 'element.style',
          line: null,
          origin: 'inline',
          declarations: decls.map((decl) => decl.out),
        },
        decls,
        isInline: true,
      });
    }
  }

  markActive(entries);
  return entries;
}

export class CssInspector {
  readonly #page: Page;
  readonly #resolver: ElementResolver;
  #cdp: CDPSession | null = null;
  #domainsEnabled = false;
  readonly #sheetHeaders = new Map<string, StyleSheetHeader>();

  private readonly onStyleSheetAdded = (event: { header?: StyleSheetHeader }): void => {
    const header = event?.header;
    if (header?.styleSheetId) this.#sheetHeaders.set(header.styleSheetId, header);
  };

  private readonly onStyleSheetRemoved = (event: { styleSheetId?: string }): void => {
    if (event?.styleSheetId) this.#sheetHeaders.delete(event.styleSheetId);
  };

  constructor(page: Page, resolver: ElementResolver) {
    this.#page = page;
    this.#resolver = resolver;
  }

  private async ensureCdp(): Promise<CDPSession> {
    if (!this.#cdp) {
      const cdp = await this.#page.context().newCDPSession(this.#page);
      const eventSource = cdp as unknown as {
        on?: (event: string, listener: (payload: never) => void) => void;
      };
      eventSource.on?.('CSS.styleSheetAdded', this.onStyleSheetAdded as (payload: never) => void);
      eventSource.on?.('CSS.styleSheetRemoved', this.onStyleSheetRemoved as (payload: never) => void);
      this.#cdp = cdp;
    }
    return this.#cdp;
  }

  /** 首次需要 DOM/CSS 域时启用一次；已有样式表通过 styleSheetAdded 事件记录 sourceURL / 行偏移。 */
  private async ensureDomains(): Promise<CDPSession> {
    const cdp = await this.ensureCdp();
    if (!this.#domainsEnabled) {
      this.#domainsEnabled = true;
      await cdp.send('DOM.enable').catch(() => undefined);
      await cdp.send('CSS.enable').catch(() => undefined);
    }
    return cdp;
  }

  private async queryNodeId(cdp: CDPSession, selector: string): Promise<number> {
    const { root } = (await cdp.send('DOM.getDocument', { depth: 0, pierce: true })) as {
      root: { nodeId: number };
    };
    const { nodeId } = (await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector })) as {
      nodeId: number;
    };
    return nodeId ?? 0;
  }

  private async readMatchedStyles(selector: string): Promise<CssMatchedStyles> {
    const cdp = await this.ensureDomains();
    const nodeId = await this.queryNodeId(cdp, selector);
    if (!nodeId) throw new UserError(`找不到元素：${selector}`, 'ELEMENT_NOT_FOUND');
    return (await cdp.send('CSS.getMatchedStylesForNode', { nodeId })) as unknown as CssMatchedStyles;
  }

  /**
   * 伪元素没有可查询的 DOM 节点和 getBoundingClientRect，优先通过 CDP 伪节点读取四边形。
   * 部分 Chromium 版本会把伪元素节点解析成宿主四边形；调用方会用 computed 推导的几何识别并替换这种情况。
   */
  private async readPseudoBox(
    selector: string,
    pseudo: 'before' | 'after'
  ): Promise<{ found: boolean; box: StyleBox | null }> {
    try {
      const cdp = await this.ensureCdp();
      const nodeId = await this.queryNodeId(cdp, selector);
      if (!nodeId) return { found: false, box: null };
      const { node } = (await cdp.send('DOM.describeNode', { nodeId, depth: 0 })) as {
        node: {
          pseudoElements?: Array<{ pseudoType?: string; backendNodeId: number }>;
        };
      };
      const pseudoNode = node.pseudoElements?.find((candidate) => candidate.pseudoType === pseudo);
      if (!pseudoNode) return { found: false, box: null };
      const { quads } = (await cdp.send('DOM.getContentQuads', {
        backendNodeId: pseudoNode.backendNodeId,
      })) as { quads: number[][] };
      return { found: true, box: boxFromQuads(quads) };
    } catch (cause) {
      throw new UserError(`读取伪元素 ::${pseudo} 盒模型失败：${describeError(cause)}`, 'PAGE_ACTION_FAILED');
    }
  }

  async getStyles(args: Omit<CssStylesArgs, 'pageId'>, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const target = await this.#resolver.resolveTarget({
      uid: args.uid,
      selector: args.selector,
      blockId: args.blockId,
      dataType: args.dataType,
      dataSubtype: args.dataSubtype,
    });
    const requested = args.computedProperties ?? [];
    const props = [...new Set([...DEFAULT_STYLE_PROPERTIES, ...requested])];
    const pseudo = args.pseudo ?? null;
    const payload = {
      computedProperties: props,
      customProperties: args.customProperties ?? [],
      pseudo,
    };
    const measured =
      target.kind === 'snapshot'
        ? await target.handle.evaluate(readElementStyles, payload)
        : await target.locator.evaluate(readElementStyles, payload);
    const { hostBox: measuredHostBox, hostOpacity, pseudoGenerated, ...result } = measured;
    const hostBox = measuredHostBox ?? null;
    let box = result.box;
    let visible = result.visible;
    if (pseudo) {
      if (pseudoGenerated === false) {
        box = null;
        visible = false;
      } else {
        const cdp = await this.readPseudoBox(await this.#resolver.verifiedSelector(target), pseudo);
        if (!cdp.found) {
          box = null;
          visible = false;
        } else {
          const estimated = result.box;
          const cdpEchoesHost =
            cdp.box !== null &&
            hostBox !== null &&
            boxesClose(cdp.box, hostBox) &&
            estimated !== null &&
            !boxesClose(estimated, hostBox);
          box = cdpEchoesHost ? estimated : cdp.box;
          visible =
            box !== null &&
            box.width > 0 &&
            box.height > 0 &&
            result.computed.display !== 'none' &&
            result.computed.visibility !== 'hidden' &&
            result.computed.visibility !== 'collapse' &&
            result.computed.opacity !== '0' &&
            (hostOpacity ?? '1') !== '0';
        }
      }
    }

    const includeMatched = args.includeMatchedRules === true;
    const includeInherited = args.includeInherited === true;
    const pageIdx = args.pageIdx ?? 0;
    const pageSize = args.pageSize ?? 10;
    if (!Number.isInteger(pageIdx) || pageIdx < 0) {
      throw new UserError(`pageIdx 必须是非负整数：${pageIdx}`, 'INVALID_ARGUMENT');
    }
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      throw new UserError(`pageSize 必须是正整数：${pageSize}`, 'INVALID_ARGUMENT');
    }

    let matchedRules: Array<Record<string, unknown>> | undefined;
    let matchedRulesTotal: number | undefined;
    let inheritedRules: Array<Record<string, unknown>> | undefined;
    let inheritedRulesTotal: number | undefined;

    if (includeMatched || includeInherited) {
      let matchedStyles: CssMatchedStyles;
      try {
        matchedStyles = await this.readMatchedStyles(await this.#resolver.verifiedSelector(target));
      } catch (cause) {
        if (cause instanceof UserError) throw cause;
        throw new UserError(`读取 CSS 匹配规则失败：${describeError(cause)}`, 'PAGE_ACTION_FAILED');
      }

      const includeUserAgent = args.includeUserAgentRules === true;
      if (includeMatched) {
        const pseudoEntry = pseudo
          ? (matchedStyles.pseudoElements ?? []).find((item) => normalizePseudo(item.pseudoType) === pseudo)
          : undefined;
        const ownMatches = pseudo ? (pseudoEntry?.matches ?? []) : (matchedStyles.matchedCSSRules ?? []);

        const computedProperties = new Set<string>();
        for (const match of ownMatches) {
          const rule = match.rule;
          if (!rule) continue;
          if (!includeUserAgent && rule.origin === 'user-agent') continue;
          for (const prop of authoredProperties(rule.style)) computedProperties.add(prop.name);
        }
        const computed: Record<string, string> = {};
        if (computedProperties.size > 0) {
          const names = [...computedProperties];
          try {
            const raw: unknown =
              target.kind === 'snapshot'
                ? await target.handle.evaluate(readComputedProperties, { properties: names, pseudo })
                : await target.locator.evaluate(readComputedProperties, { properties: names, pseudo });
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              for (const [key, value] of Object.entries(raw)) {
                if (typeof value === 'string') computed[key] = value;
              }
            }
          } catch {
            // 解析 computed value 失败不影响规则与来源的返回，只省略 resolved。
          }
          for (const [key, value] of Object.entries(result.computed)) {
            if (computed[key] === undefined && typeof value === 'string') computed[key] = value;
          }
        }

        const ownEntries = buildRuleEntries(ownMatches, pseudo ? undefined : matchedStyles.inlineStyle, {
          includeUserAgent,
          headers: this.#sheetHeaders,
          computed,
        });
        const ownRules = ownEntries.filter((entry) => !entry.isInline).map((entry) => entry.out);
        matchedRulesTotal = ownRules.length;
        const start = pageIdx * pageSize;
        matchedRules = ownRules.slice(start, start + pageSize);
      }

      if (includeInherited) {
        const inheritedEntries = pseudo
          ? [
              {
                matchedCSSRules: matchedStyles.matchedCSSRules ?? [],
                inlineStyle: matchedStyles.inlineStyle,
              },
              ...(matchedStyles.inherited ?? []),
            ]
          : (matchedStyles.inherited ?? []);
        const allInherited: Array<Record<string, unknown>> = [];
        for (let depth = 0; depth < inheritedEntries.length; depth += 1) {
          const entry = inheritedEntries[depth]!;
          const rules = buildRuleEntries(entry.matchedCSSRules ?? [], entry.inlineStyle, {
            includeUserAgent,
            headers: this.#sheetHeaders,
          });
          for (const item of rules) {
            allInherited.push({ ...item.out, inheritedDepth: depth + 1 });
          }
        }
        inheritedRulesTotal = allInherited.length;
        const start = pageIdx * pageSize;
        inheritedRules = allInherited.slice(start, start + pageSize);
      }
    }

    const response: Record<string, unknown> = {
      ...result,
      box,
      visible,
      target: {
        ...(args.uid ? { uid: args.uid } : {}),
        ...(args.selector ? { selector: args.selector } : {}),
        ...(args.blockId ? { blockId: args.blockId } : {}),
        ...(args.dataType ? { dataType: args.dataType } : {}),
        ...(args.dataSubtype ? { dataSubtype: args.dataSubtype } : {}),
      },
    };
    if (matchedRules !== undefined) {
      response.matchedRules = matchedRules;
      response.matchedRulesTotal = matchedRulesTotal ?? 0;
      response.pageIdx = pageIdx;
      response.pageSize = pageSize;
    }
    if (inheritedRules !== undefined) {
      response.inheritedRules = inheritedRules;
      response.inheritedRulesTotal = inheritedRulesTotal ?? 0;
      response.pageIdx = pageIdx;
      response.pageSize = pageSize;
    }
    return response;
  }

  async dispose(): Promise<void> {
    const cdp = this.#cdp;
    this.#cdp = null;
    this.#domainsEnabled = false;
    this.#sheetHeaders.clear();
    if (cdp) {
      cdp.off?.('CSS.styleSheetAdded', this.onStyleSheetAdded);
      cdp.off?.('CSS.styleSheetRemoved', this.onStyleSheetRemoved);
      await cdp.detach().catch(() => undefined);
    }
  }
}