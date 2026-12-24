/** 计算样式、伪元素盒模型与 CSS 匹配规则/来源读取（需要 CDP）。 */
import type { CDPSession, ElementHandle, Page } from 'playwright-core';
import { readComputedProperties, readElementStyles } from '../page-scripts/index.ts';
import type { CssStylesArgs, OperationOptions } from '../types.ts';
import { UserError, describeError } from '../utils/errors.ts';
import { boxFromQuads, type StyleBox } from '../utils/geometry.ts';
import type { ElementResolver, ResolvedTarget } from './ElementResolver.ts';
import { nodeIdsForHandles } from './cdpNode.ts';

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

interface RuleBuildOptions {
  includeUserAgent: boolean;
  headers: Map<string, StyleSheetHeader>;
  vars: Record<string, string>;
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

/** 只返回作者显式写下的声明，过滤 CDP 附带的展开 longhand 与 implicit 展开。 */
function authoredProperties(style: CssStyle | undefined): CssProperty[] {
  const props = style?.cssProperties ?? [];
  const explicit = props.filter((prop) => prop.range !== undefined || prop.text !== undefined);
  if (explicit.length > 0) return explicit;
  const seen = new Set<string>();
  const result: CssProperty[] = [];
  for (const prop of props) {
    if (prop.implicit) continue;
    const key = `${prop.name}|${prop.value}|${prop.important ? '1' : '0'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(prop);
  }
  return result;
}

function splitTopLevelComma(text: string): [string, string | undefined] {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) return [text.slice(0, i), text.slice(i + 1)];
  }
  return [text, undefined];
}

function substituteVarsInner(value: string, vars: Record<string, string>, depth: number): string | undefined {
  if (depth > 12) return undefined;
  const marker = value.indexOf('var(');
  if (marker === -1) return value;
  const openIndex = marker + 4;
  let level = 1;
  let quote: string | null = null;
  let closeIndex = -1;
  for (let i = openIndex; i < value.length; i++) {
    const ch = value[i]!;
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') level++;
    else if (ch === ')') {
      level--;
      if (level === 0) {
        closeIndex = i;
        break;
      }
    }
  }
  if (closeIndex === -1) return undefined;
  const inner = value.slice(openIndex, closeIndex);
  const [rawName, rawFallback] = splitTopLevelComma(inner);
  const name = rawName.trim();
  if (!name.startsWith('--')) return undefined;
  let replacement: string | undefined;
  const fromVar = vars[name];
  if (fromVar !== undefined && fromVar.trim() !== '') replacement = fromVar.trim();
  else if (rawFallback !== undefined) {
    const fallbackValue = substituteVarsInner(rawFallback.trim(), vars, depth + 1);
    if (fallbackValue !== undefined && fallbackValue !== '') replacement = fallbackValue;
  }
  if (replacement === undefined) return undefined;
  const next = value.slice(0, marker) + replacement + value.slice(closeIndex + 1);
  return substituteVarsInner(next, vars, depth + 1);
}

/** 把声明值中的 var(--token[, fallback]) 替换为自定义属性当前值；无法完整解析时返回 undefined。 */
export function substituteCssVariables(value: string, vars: Record<string, string>): string | undefined {
  if (!value.includes('var(')) return undefined;
  return substituteVarsInner(value, vars, 0);
}

function collectVarNames(value: string, into: Set<string>): void {
  const re = /var\(\s*(--[A-Za-z0-9_-]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(value)) !== null) into.add(match[1]!);
}

function buildRuleEntries(
  matches: CssRuleMatch[],
  inlineStyle: CssStyle | undefined,
  options: RuleBuildOptions
): Array<{ out: Record<string, unknown>; isInline: boolean }> {
  const entries: Array<{ out: Record<string, unknown>; isInline: boolean }> = [];
  const pushStyle = (style: CssStyle | undefined, meta: Record<string, unknown>, isInline: boolean): void => {
    const props = authoredProperties(style);
    if (props.length === 0) return;
    const declarations = props.map((prop) => {
      const important = prop.important === true || /!important\s*$/i.test(prop.value);
      const cleanValue = prop.value.replace(/\s*!important\s*$/i, '').trim();
      const out: Record<string, unknown> = { property: prop.name, value: cleanValue };
      if (important) out.important = true;
      const resolved = substituteCssVariables(cleanValue, options.vars);
      if (resolved !== undefined && resolved !== '') out.resolved = resolved;
      return out;
    });
    entries.push({ out: { ...meta, declarations }, isInline });
  };

  for (const match of matches) {
    const rule = match.rule;
    if (!rule) continue;
    const origin = rule.origin ?? 'regular';
    if (!options.includeUserAgent && origin === 'user-agent') continue;
    if (authoredProperties(rule.style).length === 0) continue;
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
    const line = rule.style?.range
      ? (header?.startLine ?? 0) + rule.style.range.startLine + 1
      : null;
    const media = (rule.media ?? [])
      .map((item) => item.text)
      .filter((text): text is string => typeof text === 'string' && text.trim().length > 0);
    const meta: Record<string, unknown> = {
      selector: rule.selectorList?.text ?? '',
      source,
      line,
      origin,
    };
    if (rawUrl) meta.url = rawUrl;
    if (media.length > 0) meta.media = media;
    pushStyle(rule.style, meta, false);
  }

  pushStyle(inlineStyle, { selector: '(inline style)', source: 'element.style', line: null, origin: 'inline' }, true);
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

  private async ensureDomains(): Promise<CDPSession> {
    const cdp = await this.ensureCdp();
    if (!this.#domainsEnabled) {
      this.#domainsEnabled = true;
      await cdp.send('DOM.enable').catch(() => undefined);
      await cdp.send('CSS.enable').catch(() => undefined);
    }
    return cdp;
  }

  /** 快照目标优先用缓存 nodeId 或精确句柄桥接；selector 目标先用 CDP querySelector，shadow 场景回退句柄桥接。 */
  private async resolveNodeId(cdp: CDPSession, target: ResolvedTarget): Promise<number> {
    if (target.kind === 'snapshot' && target.nodeId !== undefined) return target.nodeId;
    if (target.kind === 'selector') {
      const rootResult = (await cdp.send('DOM.getDocument', { depth: 0, pierce: true })) as {
        root: { nodeId: number };
      };
      const { nodeId } = (await cdp.send('DOM.querySelector', {
        nodeId: rootResult.root.nodeId,
        selector: target.selector,
      })) as { nodeId?: number };
      if (nodeId) return nodeId;
    }
    const handle: ElementHandle | null =
      target.kind === 'snapshot' ? target.handle : await target.locator.elementHandle();
    if (!handle) throw new UserError('找不到目标元素，无法定位 CDP 节点', 'ELEMENT_NOT_FOUND');
    try {
      const [nodeId] = await nodeIdsForHandles(this.#page, cdp, [handle]);
      if (nodeId) return nodeId;
    } finally {
      if (target.kind === 'selector') await handle.dispose().catch(() => undefined);
    }
    throw new UserError('无法解析目标元素的 CDP 节点（可能已移出文档）', 'ELEMENT_NOT_FOUND');
  }

  private async readPseudoBox(
    cdp: CDPSession,
    nodeId: number,
    pseudo: 'before' | 'after'
  ): Promise<{ found: boolean; box: StyleBox | null }> {
    try {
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
      const box = boxFromQuads(quads);
      return { found: box !== null, box };
    } catch (cause) {
      throw new UserError(`读取伪元素 ::${pseudo} 盒模型失败：${describeError(cause)}`, 'PAGE_ACTION_FAILED');
    }
  }

  private async readMatchedStyles(cdp: CDPSession, nodeId: number): Promise<CssMatchedStyles> {
    try {
      return (await cdp.send('CSS.getMatchedStylesForNode', { nodeId })) as unknown as CssMatchedStyles;
    } catch (cause) {
      throw new UserError(`读取 CSS 匹配规则失败：${describeError(cause)}`, 'PAGE_ACTION_FAILED');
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
    const measured =
      target.kind === 'snapshot'
        ? await target.handle.evaluate(readElementStyles, {
            computedProperties: props,
            customProperties: args.customProperties ?? [],
            pseudo,
          })
        : await target.locator.evaluate(readElementStyles, {
            computedProperties: props,
            customProperties: args.customProperties ?? [],
            pseudo,
          });
    const { pseudoGenerated, ...result } = measured;
    let box = result.box;
    let visible = result.visible;

    let cdp: CDPSession | null = null;
    let nodeId: number | null = null;
    if (pseudo || args.includeMatchedRules === true || args.includeInherited === true) {
      cdp = await this.ensureDomains();
      nodeId = await this.resolveNodeId(cdp, target);
    }

    if (pseudo) {
      if (pseudoGenerated === false || !cdp || nodeId === null) {
        box = null;
        visible = false;
      } else {
        const cdpBox = await this.readPseudoBox(cdp, nodeId, pseudo);
        box = cdpBox.found ? cdpBox.box : null;
        visible =
          box !== null &&
          box.width > 0 &&
          box.height > 0 &&
          result.computed.display !== 'none' &&
          result.computed.visibility !== 'hidden' &&
          result.computed.visibility !== 'collapse' &&
          result.computed.opacity !== '0';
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

    if ((includeMatched || includeInherited) && cdp && nodeId !== null) {
      const matchedStyles = await this.readMatchedStyles(cdp, nodeId);
      const includeUserAgent = args.includeUserAgentRules === true;
      const pseudoEntry = pseudo
        ? (matchedStyles.pseudoElements ?? []).find((item) => normalizePseudo(item.pseudoType) === pseudo)
        : undefined;
      const ownMatches = pseudo ? (pseudoEntry?.matches ?? []) : (matchedStyles.matchedCSSRules ?? []);
      const ownInline = pseudo ? undefined : matchedStyles.inlineStyle;

      const inheritedSources = includeInherited
        ? pseudo
          ? [{ matches: matchedStyles.matchedCSSRules ?? [], inline: matchedStyles.inlineStyle, depth: 0 }]
          : []
        : [];
      const realInherited = includeInherited
        ? (matchedStyles.inherited ?? []).map((entry, index) => ({
            matches: entry.matchedCSSRules ?? [],
            inline: entry.inlineStyle,
            depth: index + 1,
          }))
        : [];
      const allInheritedSources = [...inheritedSources, ...realInherited];

      // 读取所有涉及 var() 的自定义属性当前值，用于把每条声明自己的 var() 解析为令牌值（不拿最终属性值冒充）。
      const varNames = new Set<string>();
      for (const match of ownMatches) {
        if (!includeUserAgent && match.rule?.origin === 'user-agent') continue;
        for (const prop of authoredProperties(match.rule?.style)) collectVarNames(prop.value, varNames);
      }
      if (ownInline && (includeMatched || includeInherited)) {
        for (const prop of authoredProperties(ownInline)) collectVarNames(prop.value, varNames);
      }
      for (const source of allInheritedSources) {
        for (const match of source.matches) {
          if (!includeUserAgent && match.rule?.origin === 'user-agent') continue;
          for (const prop of authoredProperties(match.rule?.style)) collectVarNames(prop.value, varNames);
        }
        for (const prop of authoredProperties(source.inline)) collectVarNames(prop.value, varNames);
      }

      let vars: Record<string, string> = {};
      if (varNames.size > 0) {
        try {
          vars =
            target.kind === 'snapshot'
              ? await target.handle.evaluate(readComputedProperties, { properties: [...varNames], pseudo })
              : await target.locator.evaluate(readComputedProperties, { properties: [...varNames], pseudo });
        } catch {
          vars = {};
        }
      }

      const ruleOptions: RuleBuildOptions = {
        includeUserAgent,
        headers: this.#sheetHeaders,
        vars,
      };

      if (includeMatched) {
        const ownEntries = buildRuleEntries(ownMatches, ownInline, ruleOptions);
        // CDP 原始匹配数组大致按特异性由低到高排列；反转为高优先级候选在前便于分页阅读。
        const ownRules = ownEntries
          .filter((entry) => !entry.isInline)
          .map((entry) => entry.out)
          .reverse();
        matchedRulesTotal = ownRules.length;
        const start = pageIdx * pageSize;
        matchedRules = ownRules.slice(start, start + pageSize);
      }

      if (includeInherited) {
        const allInherited: Array<Record<string, unknown>> = [];
        for (const source of allInheritedSources) {
          const rules = buildRuleEntries(source.matches, source.inline, ruleOptions);
          for (const rule of rules) {
            allInherited.push({
              ...rule.out,
              ...(source.depth === 0 ? { isHost: true } : {}),
              inheritedDepth: source.depth,
            });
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
