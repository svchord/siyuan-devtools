/** 可选的 Accessibility Tree 快照：通过 CDP 读取完整 AX 树并映射回 DOM 元素句柄。 */
import type { CDPSession, ElementHandle, Page } from 'playwright-core';
import { resolveDomPaths, settle, type DomPathStep } from '../page-scripts/index.ts';
import type { SnapshotEntry, SnapshotStore } from '../SnapshotStore.ts';
import { UserError, describeError } from '../utils/errors.ts';
import type { BuiltSnapshot, SnapshotArgs } from './SnapshotBuilder.ts';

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

interface DomTreeNode {
  nodeId: number;
  backendNodeId?: number;
  nodeType: number;
  children?: DomTreeNode[];
  shadowRoots?: DomTreeNode[];
}

interface BackendInfo {
  path: DomPathStep[];
  isElement: boolean;
}

type SnapshotItem =
  | { kind: 'text'; text: string }
  | { kind: 'element'; role: string; name: string; flags: string[]; path: DomPathStep[]; elementIndex: number };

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

function buildDomPathMap(root: DomTreeNode): {
  backendInfo: Map<number, BackendInfo>;
  nodeIdToBackend: Map<number, number>;
} {
  const backendInfo = new Map<number, BackendInfo>();
  const nodeIdToBackend = new Map<number, number>();

  const record = (node: DomTreeNode, path: DomPathStep[], isElement: boolean): void => {
    if (typeof node.backendNodeId === 'number') backendInfo.set(node.backendNodeId, { path, isElement });
    if (typeof node.nodeId === 'number' && typeof node.backendNodeId === 'number') {
      nodeIdToBackend.set(node.nodeId, node.backendNodeId);
    }
  };

  const visitElement = (node: DomTreeNode, path: DomPathStep[]): void => {
    record(node, path, true);
    let childIndex = 0;
    for (const child of node.children ?? []) {
      if (child.nodeType === 1) {
        visitElement(child, [...path, { kind: 'child', index: childIndex }]);
        childIndex += 1;
      } else if (child.nodeType === 3 || child.nodeType === 8) {
        record(child, path, false);
      }
    }
    for (const shadow of node.shadowRoots ?? []) {
      const shadowPath: DomPathStep[] = [...path, { kind: 'shadow' }];
      record(shadow, shadowPath, false);
      let shadowChildIndex = 0;
      for (const child of shadow.children ?? []) {
        if (child.nodeType === 1) {
          visitElement(child, [...shadowPath, { kind: 'child', index: shadowChildIndex }]);
          shadowChildIndex += 1;
        } else if (child.nodeType === 3 || child.nodeType === 8) {
          record(child, shadowPath, false);
        }
      }
    }
  };

  record(root, [], false);
  let rootChildIndex = 0;
  for (const child of root.children ?? []) {
    if (child.nodeType === 1) {
      visitElement(child, [{ kind: 'child', index: rootChildIndex }]);
      rootChildIndex += 1;
    } else if (child.nodeType === 3 || child.nodeType === 8) {
      record(child, [], false);
    }
  }
  return { backendInfo, nodeIdToBackend };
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
  else if (pressed === 'mixed') flags.push('pressed=mixed');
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
    let root: DomTreeNode;
    try {
      const [ax, dom] = await Promise.all([
        cdp.send('Accessibility.getFullAXTree') as Promise<unknown>,
        cdp.send('DOM.getDocument', { depth: -1, pierce: true }) as Promise<unknown>,
      ]);
      nodes = ((ax as { nodes?: AxNode[] }).nodes ?? []).slice();
      root = (dom as { root: DomTreeNode }).root;
    } catch (cause) {
      throw new UserError(`读取 Accessibility 快照失败：${describeError(cause)}`, 'PAGE_ACTION_FAILED');
    }
    options.signal?.throwIfAborted();
    const { backendInfo, nodeIdToBackend } = buildDomPathMap(root);

    let rootPath: DomPathStep[] | null = null;
    if (args.selector) {
      let nodeId = 0;
      try {
        const result = (await cdp.send('DOM.querySelector', {
          nodeId: root.nodeId,
          selector: args.selector,
        })) as { nodeId?: number };
        nodeId = result.nodeId ?? 0;
      } catch (cause) {
        throw new UserError(`take_snapshot 的 selector 不合法：${args.selector}（${describeError(cause)}）`, 'INVALID_SELECTOR');
      }
      if (!nodeId) {
        throw new UserError(`take_snapshot 的 selector 找不到元素：${args.selector}`, 'ELEMENT_NOT_FOUND');
      }
      const backendId = nodeIdToBackend.get(nodeId);
      const info = backendId === undefined ? undefined : backendInfo.get(backendId);
      if (!info) {
        throw new UserError(`take_snapshot 的 selector 找不到元素：${args.selector}`, 'ELEMENT_NOT_FOUND');
      }
      rootPath = info.path;
    }

    const allowedBackend = (backendId: number | undefined): boolean => {
      if (!rootPath) return true;
      if (backendId === undefined) return false;
      const info = backendInfo.get(backendId);
      if (!info || rootPath.length > info.path.length) return false;
      for (let index = 0; index < rootPath.length; index += 1) {
        const left = rootPath[index]!;
        const right = info.path[index]!;
        if (left.kind !== right.kind) return false;
        if (left.kind === 'child' && left.index !== right.index) return false;
      }
      return true;
    };

    const maxElements = args.maxElements && args.maxElements > 0 ? Math.floor(args.maxElements) : 300;
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const roots = nodes.filter((node) => !node.parentId);
    const visited = new Set<string>();
    const items: SnapshotItem[] = [];
    let elementCount = 0;
    let truncated = false;
    let stopped = false;

    const walk = (node: AxNode | undefined, ancestorName: string | null): void => {
      if (!node || stopped || visited.has(node.nodeId)) return;
      visited.add(node.nodeId);
      const ignored = node.ignored === true;
      const role = ignored ? '' : normalizeWhitespace(node.role?.value);
      const nameRaw = ignored ? '' : normalizeWhitespace(node.name?.value);
      const name = truncateText(nameRaw, 160);

      if (!ignored) {
        if (role === 'StaticText') {
          if (allowedBackend(node.backendDOMNodeId) && name && !(ancestorName && (ancestorName === name || ancestorName.includes(name)))) {
            items.push({ kind: 'text', text: `text "${name}"` });
          }
        } else if (role && !SKIP_ROLES.has(role)) {
          if (allowedBackend(node.backendDOMNodeId)) {
            const roleForbidden = role === 'Iframe' && args.verbose !== true;
            const includeGeneric = role === 'generic' && args.verbose === true && name.length > 0;
            const shouldEmitRole = role !== 'generic' || includeGeneric;
            if (shouldEmitRole && !roleForbidden && (name.length > 0 || ALWAYS_EMIT_ROLES.has(role))) {
              const backendId = node.backendDOMNodeId;
              const info = backendId === undefined ? undefined : backendInfo.get(backendId);
              if (info?.isElement) {
                if (elementCount >= maxElements) {
                  truncated = true;
                  stopped = true;
                  return;
                }
                items.push({
                  kind: 'element',
                  role,
                  name,
                  flags: collectFlags(node),
                  path: info.path,
                  elementIndex: elementCount,
                });
                elementCount += 1;
              }
            }
          }
        }
      }

      const nextAncestor = !ignored && role !== 'StaticText' && nameRaw ? nameRaw : ancestorName;
      for (const childId of node.childIds ?? []) {
        walk(byId.get(childId), nextAncestor);
        if (stopped) return;
      }
    };

    if (roots.length > 0) {
      for (const rootNode of roots) {
        walk(rootNode, null);
        if (stopped) break;
      }
    } else if (nodes[0]) {
      walk(nodes[0], null);
    }

    const elements = items.filter((item): item is Extract<SnapshotItem, { kind: 'element' }> => item.kind === 'element');
    const paths = elements.map((item) => item.path);
    const entries: SnapshotEntry[] = [];
    const resolved = new Array<boolean>(paths.length).fill(false);
    let committed = false;

    try {
      if (paths.length > 0) {
        const resultHandle = await this.#page.evaluateHandle(resolveDomPaths, paths);
        try {
          const selectors =
            ((await resultHandle.evaluate(
              (result: { selectors: Array<string | null> }) => result.selectors
            )) as Array<string | null>) ?? [];
          const elementsHandle = await resultHandle.getProperty('elements');
          try {
            const properties = await elementsHandle.getProperties();
            try {
              for (let index = 0; index < paths.length; index += 1) {
                const property = properties.get(String(index));
                const element: ElementHandle | null = property?.asElement() ?? null;
                if (element) {
                  entries.push({ handle: element, selector: selectors[index] ?? null });
                  resolved[index] = true;
                } else {
                  await property?.dispose().catch(() => undefined);
                }
              }
            } finally {
              for (const [key, property] of properties) {
                if (!/^\d+$/.test(key) || Number(key) >= paths.length) {
                  await property.dispose().catch(() => undefined);
                }
              }
            }
          } finally {
            await elementsHandle.dispose().catch(() => undefined);
          }
        } finally {
          await resultHandle.dispose().catch(() => undefined);
        }
      }

      const uidByCandidate: Array<string | null> = new Array<string | null>(paths.length).fill(null);
      let uidCounter = 0;
      for (let index = 0; index < paths.length; index += 1) {
        if (!resolved[index]) continue;
        uidCounter += 1;
        uidByCandidate[index] = `${snapshotId}_${uidCounter}`;
      }
      const lines: string[] = [];
      for (const item of items) {
        if (item.kind === 'text') {
          lines.push(`- ${item.text}`);
          continue;
        }
        const uid = uidByCandidate[item.elementIndex];
        if (!uid) continue;
        const suffix = item.flags.length > 0 ? ` (${item.flags.join(', ')})` : '';
        lines.push(`- ${item.role}${item.name ? ` "${item.name}"` : ''} [uid=${uid}]${suffix}`);
      }

      this.#snapshots.commit(snapshotId, entries);
      committed = true;
      return { text: lines.join('\n'), count: entries.length, truncated };
    } finally {
      if (!committed) {
        for (const entry of entries) await entry.handle.dispose().catch(() => undefined);
      }
    }
  }

  async dispose(): Promise<void> {
    const cdp = this.#cdp;
    this.#cdp = null;
    this.#enabled = false;
    if (cdp) await cdp.detach().catch(() => undefined);
  }
}