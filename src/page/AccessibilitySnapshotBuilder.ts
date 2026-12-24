/** 可选的 Accessibility Tree 快照：通过 CDP 读取完整 AX 树并按 backendNodeId 解析回元素句柄。 */
import type { CDPSession, ElementHandle, Page } from 'playwright-core';
import { settle } from '../page-scripts/index.ts';
import type { SnapshotEntry, SnapshotStore } from '../SnapshotStore.ts';
import { UserError, describeError } from '../utils/errors.ts';
import type { BuiltSnapshot, SnapshotArgs } from './SnapshotBuilder.ts';
import { elementsForBackendIds } from './cdpNode.ts';

interface AxValue {
  value?: unknown;
}

interface AxProperty {
  name: string;
  value?: AxValue;
}

interface AxNode {
  nodeId: string;
  parentId?: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  properties?: AxProperty[];
  backendDOMNodeId?: number;
  childIds?: string[];
}

type SnapshotItem =
  | { kind: 'text'; text: string; ownerCandidateIndex: number | null }
  | { kind: 'element'; candidateIndex: number; role: string; name: string; flags: string[] };

const SKIP_ROLES = new Set(['InlineTextBox', 'none', 'presentation', 'RootWebArea']);
const ALWAYS_EMIT_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'option',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'treeitem',
  'gridcell',
  'columnheader',
  'rowheader',
  'cell',
  'scrollbar',
  'progressbar',
  'meter',
  'dialog',
  'alertdialog',
  'alert',
  'menu',
  'menubar',
  'tablist',
  'toolbar',
  'navigation',
  'main',
  'complementary',
  'banner',
  'contentinfo',
  'form',
  'search',
  'region',
  'tabpanel',
  'tree',
  'grid',
  'table',
  'treegrid',
]);

function normalizeWhitespace(value: unknown): string {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function truncateText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function collectFlags(node: AxNode): string[] {
  const props = new Map<string, unknown>();
  for (const prop of node.properties ?? []) props.set(prop.name, prop.value?.value);
  const flags: string[] = [];
  const checked = props.get('checked');
  if (checked === true || checked === 'true') flags.push('checked');
  else if (checked === 'mixed') flags.push('checked=mixed');
  if (props.get('disabled') === true) flags.push('disabled');
  const expanded = props.get('expanded');
  if (typeof expanded === 'boolean') flags.push(`expanded=${expanded}`);
  const selected = props.get('selected');
  if (selected === true) flags.push('selected');
  const pressed = props.get('pressed');
  if (typeof pressed === 'boolean') flags.push(`pressed=${pressed}`);
  else if (pressed === 'mixed') flags.push(`pressed=mixed`);
  const level = props.get('level');
  if (typeof level === 'number' || (typeof level === 'string' && level !== '')) flags.push(`level=${String(level)}`);
  const value = normalizeWhitespace(node.value?.value);
  if (value) flags.push(`value="${truncateText(value, 80)}"`);
  return flags;
}

export class AccessibilitySnapshotBuilder {
  readonly #page: Page;
  readonly #snapshots: SnapshotStore;
  #cdp: CDPSession | null = null;
  #enabled = false;

  constructor(page: Page, snapshots: SnapshotStore) {
    this.#page = page;
    this.#snapshots = snapshots;
  }

  private async ensureCdp(): Promise<CDPSession> {
    if (!this.#cdp) {
      this.#cdp = await this.#page.context().newCDPSession(this.#page);
    }
    const cdp = this.#cdp;
    if (!this.#enabled) {
      try {
        await cdp.send('DOM.enable');
        await cdp.send('Accessibility.enable');
      } catch (cause) {
        throw new UserError(`读取 Accessibility 快照失败：${describeError(cause)}`, 'PAGE_ACTION_FAILED');
      }
      this.#enabled = true;
    }
    return cdp;
  }

  async build(
    args: SnapshotArgs,
    options: { signal?: AbortSignal; skipSettle?: boolean } = {}
  ): Promise<BuiltSnapshot> {
    options.signal?.throwIfAborted();
    if (!options.skipSettle) await this.#page.evaluate(settle);
    options.signal?.throwIfAborted();
    const snapshotId = this.#snapshots.allocate();
    const cdp = await this.ensureCdp();

    let nodes: AxNode[];
    try {
      const ax = (await cdp.send('Accessibility.getFullAXTree')) as { nodes?: AxNode[] };
      nodes = (ax.nodes ?? []).slice();
    } catch (cause) {
      throw new UserError(`读取 Accessibility 快照失败：${describeError(cause)}`, 'PAGE_ACTION_FAILED');
    }
    options.signal?.throwIfAborted();

    let rootElement: ElementHandle | null = null;
    if (args.selector) {
      rootElement = await this.#page.$(args.selector);
      if (!rootElement) {
        throw new UserError(`take_snapshot 的 selector 找不到元素：${args.selector}`, 'ELEMENT_NOT_FOUND');
      }
    }

    try {
      const maxElements = args.maxElements && args.maxElements > 0 ? Math.floor(args.maxElements) : 300;
      const byId = new Map(nodes.map((node) => [node.nodeId, node]));
      const roots = nodes.filter((node) => !node.parentId);
      const visited = new Set<string>();
      const items: SnapshotItem[] = [];
      const candidates: Array<number | null> = [];
      let truncated = false;
      let stopped = false;

      const walk = (node: AxNode | undefined, ancestorName: string | null, ownerIndex: number | null): void => {
        if (!node || stopped || visited.has(node.nodeId)) return;
        visited.add(node.nodeId);
        const ignored = node.ignored === true;
        const role = ignored ? '' : normalizeWhitespace(node.role?.value);
        const nameRaw = ignored ? '' : normalizeWhitespace(node.name?.value);
        const name = truncateText(nameRaw, 160);
        let nextOwner = ownerIndex;

        if (!ignored) {
          if (role === 'StaticText') {
            if (name && !(ancestorName && (ancestorName === name || ancestorName.includes(name)))) {
              items.push({ kind: 'text', text: `text "${name}"`, ownerCandidateIndex: ownerIndex });
            }
          } else if (role && !SKIP_ROLES.has(role)) {
            const roleForbidden = role === 'Iframe' && args.verbose !== true;
            const includeGeneric = role === 'generic' && args.verbose === true && name.length > 0;
            const shouldEmitRole = role !== 'generic' || includeGeneric;
            if (shouldEmitRole && !roleForbidden && (name.length > 0 || ALWAYS_EMIT_ROLES.has(role))) {
              if (candidates.length >= maxElements) {
                truncated = true;
                stopped = true;
                return;
              }
              const candidateIndex = candidates.length;
              candidates.push(node.backendDOMNodeId ?? null);
              nextOwner = candidateIndex;
              items.push({ kind: 'element', candidateIndex, role, name, flags: collectFlags(node) });
            }
          }
        }

        const nextAncestor = !ignored && role !== 'StaticText' && nameRaw ? nameRaw : ancestorName;
        for (const childId of node.childIds ?? []) {
          walk(byId.get(childId), nextAncestor, nextOwner);
          if (stopped) return;
        }
      };

      const rootList = roots.length > 0 ? roots : nodes[0] ? [nodes[0]] : [];
      for (const rootNode of rootList) {
        walk(rootNode, null, null);
        if (stopped) break;
      }

      const resolved = await elementsForBackendIds(this.#page, cdp, candidates);
      let committed = false;
      try {
        const keptCandidates = new Set<number>();
        const entries: SnapshotEntry[] = [];
        const uidByCandidate = new Map<number, string>();

        const inRoot = await this.subtreeFlags(rootElement, resolved);
        for (let index = 0; index < resolved.length; index++) {
          if (!inRoot[index]) continue;
          keptCandidates.add(index);
        }
        for (let index = 0; index < resolved.length; index++) {
          if (!keptCandidates.has(index)) continue;
          const entry = resolved[index]!;
          uidByCandidate.set(index, `${snapshotId}_${entries.length + 1}`);
          entries.push({
            handle: entry.handle,
            selector: entry.selector,
            ...(entry.nodeId !== null ? { nodeId: entry.nodeId } : {}),
            backendNodeId: entry.backendNodeId,
          });
        }

        const lines: string[] = [];
        for (const item of items) {
          if (item.kind === 'text') {
            const keep = rootElement
              ? item.ownerCandidateIndex !== null && keptCandidates.has(item.ownerCandidateIndex)
              : true;
            if (keep) lines.push(`- ${item.text}`);
            continue;
          }
          const uid = uidByCandidate.get(item.candidateIndex);
          if (!uid) continue;
          const suffix = item.flags.length > 0 ? ` (${item.flags.join(', ')})` : '';
          lines.push(`- ${item.role}${item.name ? ` "${item.name}"` : ''} [uid=${uid}]${suffix}`);
        }

        this.#snapshots.commit(snapshotId, entries);
        committed = true;
        return { text: lines.join('\n'), count: entries.length, truncated };
      } finally {
        if (!committed) {
          for (const entry of resolved) {
            if (entry) await entry.handle.dispose().catch(() => undefined);
          }
        }
      }
    } finally {
      await rootElement?.dispose().catch(() => undefined);
    }
  }

  private async subtreeFlags(
    rootElement: ElementHandle | null,
    resolved: Array<{ handle: ElementHandle } | null>
  ): Promise<boolean[]> {
    if (!rootElement) return resolved.map((entry) => entry !== null);
    const handles = resolved.map((entry) => entry?.handle ?? null);
    return this.#page.evaluate((arg: unknown): boolean[] => {
      const [root, els] = arg as [Element, Array<Element | null>];
      return els.map((el) => (el ? root === el || root.contains(el) : false));
    }, [rootElement, handles] as unknown);
  }

  async dispose(): Promise<void> {
    const cdp = this.#cdp;
    this.#cdp = null;
    this.#enabled = false;
    if (cdp) await cdp.detach().catch(() => undefined);
  }
}
