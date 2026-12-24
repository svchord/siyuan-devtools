/**
 * Playwright ElementHandle 与 CDP DOM nodeId 之间的桥接（支持 shadow DOM）。
 * 临时 globalThis 键只在函数执行期间存在，返回前删除并释放 CDP RemoteObject group，
 * 持久引用只留在 Node 侧的 ElementHandle / SnapshotStore 中。
 */
import { randomUUID } from 'node:crypto';
import type { CDPSession, ElementHandle, Page } from 'playwright-core';

async function ensureDomRoot(cdp: CDPSession): Promise<void> {
  await cdp.send('DOM.enable');
  await cdp.send('DOM.getDocument', { depth: 0, pierce: true });
}

function randomKey(prefix: string): string {
  return `__syd_${prefix}_${randomUUID().replace(/-/g, '')}`;
}

async function deleteGlobal(page: Page, key: string): Promise<void> {
  await page
    .evaluate((name) => {
      try {
        delete (globalThis as Record<string, unknown>)[name];
      } catch {
        // ignore
      }
    }, key)
    .catch(() => undefined);
}

async function globalObjectId(cdp: CDPSession, group: string): Promise<string> {
  const { result } = await cdp.send('Runtime.evaluate', { expression: 'globalThis', objectGroup: group });
  if (!result.objectId) throw new Error('无法获取页面 globalThis 的 CDP objectId');
  return result.objectId;
}

/** 批量把 Playwright ElementHandle 解析为当前 CDP 会话可用的 nodeId。 */
export async function nodeIdsForHandles(
  page: Page,
  cdp: CDPSession,
  handles: readonly ElementHandle[]
): Promise<Array<number | null>> {
  if (handles.length === 0) return [];
  await ensureDomRoot(cdp);
  const key = randomKey('n');
  const group = key;
  await page.evaluate((arg: unknown) => {
    const [name, els] = arg as [string, Element[]];
    Object.defineProperty(globalThis, name, { value: els, configurable: true });
  }, [key, [...handles]] as unknown);
  try {
    const { result: arrayObj } = await cdp.send('Runtime.evaluate', {
      expression: `globalThis[${JSON.stringify(key)}]`,
      objectGroup: group,
    });
    if (!arrayObj.objectId) return handles.map(() => null);
    const { result } = await cdp.send('Runtime.getProperties', {
      objectId: arrayObj.objectId,
      ownProperties: true,
    });
    const byIndex = new Map<number, string>();
    for (const prop of result) {
      if (!/^\d+$/.test(prop.name) || !prop.value?.objectId) continue;
      byIndex.set(Number(prop.name), prop.value.objectId);
    }
    const out: Array<number | null> = handles.map(() => null);
    await Promise.all(
      [...byIndex.entries()].map(async ([index, objectId]) => {
        if (index < 0 || index >= handles.length) return;
        try {
          const { nodeId } = await cdp.send('DOM.requestNode', { objectId });
          out[index] = nodeId || null;
        } catch {
          out[index] = null;
        } finally {
          await cdp.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
        }
      })
    );
    return out;
  } finally {
    await deleteGlobal(page, key);
    await cdp.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => undefined);
  }
}

export interface ResolvedBackendElement {
  handle: ElementHandle;
  nodeId: number | null;
  backendNodeId: number;
  selector: string | null;
}

/** 按 AX 树给出的 backendNodeId 直接解析元素，避免全量 DOM 路径序列化与索引竞态。 */
export async function elementsForBackendIds(
  page: Page,
  cdp: CDPSession,
  backendIds: Array<number | null>
): Promise<Array<ResolvedBackendElement | null>> {
  const out: Array<ResolvedBackendElement | null> = backendIds.map(() => null);
  const pending = backendIds
    .map((backendNodeId, index) => ({ backendNodeId, index }))
    .filter((item): item is { backendNodeId: number; index: number } => item.backendNodeId !== null);
  if (pending.length === 0) return out;

  await ensureDomRoot(cdp);
  const key = randomKey('ax');
  const group = key;
  const ownedHandles: ElementHandle[] = [];
  const objectIds: Array<{ index: number; objectId: string; nodeId: number | null }> = [];
  const globalId = await globalObjectId(cdp, group);

  try {
    for (let start = 0; start < pending.length; start += 64) {
      const chunk = pending.slice(start, start + 64);
      const resolvedChunk = await Promise.all(
        chunk.map(async ({ backendNodeId, index }) => {
          try {
            const { object } = await cdp.send('DOM.resolveNode', { backendNodeId, objectGroup: group });
            if (!object.objectId || object.subtype === 'null') return null;
            const { nodeId } = await cdp.send('DOM.requestNode', { objectId: object.objectId });
            return { index, objectId: object.objectId, nodeId: nodeId || null };
          } catch {
            return null;
          }
        })
      );
      const ok = resolvedChunk.filter(
        (item): item is { index: number; objectId: string; nodeId: number | null } => item !== null
      );
      if (ok.length === 0) continue;
      objectIds.push(...ok);
      await cdp.send('Runtime.callFunctionOn', {
        objectId: globalId,
        functionDeclaration:
          'function(k, indices, ...els) { const a = globalThis[k] || (globalThis[k] = []); for (let i = 0; i < els.length; i++) a[indices[i]] = els[i]; }',
        arguments: [
          { value: key },
          { value: ok.map((item) => item.index) },
          ...ok.map((item) => ({ objectId: item.objectId })),
        ],
        objectGroup: group,
        returnByValue: true,
      });
    }

    if (objectIds.length === 0) return out;

    const arrayHandle = await page.evaluateHandle((name) => (globalThis as Record<string, unknown>)[name], key);
    try {
      const pairs: Array<{ item: (typeof objectIds)[number]; handle: ElementHandle }> = [];
      for (const item of objectIds) {
        const prop = await arrayHandle.getProperty(String(item.index));
        const handle = prop.asElement();
        if (handle) {
          ownedHandles.push(handle);
          pairs.push({ item, handle });
        } else {
          await prop.dispose().catch(() => undefined);
        }
      }
      const selectors = (await arrayHandle.evaluate(
        (arr: unknown, length) => {
          const items = arr as Array<Element | undefined>;
          const cssEscape = (value: string): string => {
            if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
            return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
          };
          const cssPath = (el: Element): string | null => {
            if (typeof ShadowRoot !== 'undefined' && el.getRootNode() instanceof ShadowRoot) return null;
            if (el === document.documentElement) return 'html';
            const id = el.getAttribute('id');
            if (id) {
              const sel = `#${cssEscape(id)}`;
              try {
                if (document.querySelectorAll(sel).length === 1) return sel;
              } catch {
                // fall through
              }
            }
            const parts: string[] = [];
            let node: Element | null = el;
            while (node && node !== document.documentElement) {
              const tag = node.tagName.toLowerCase();
              if (tag === 'body') {
                parts.unshift('body');
                break;
              }
              const parent: Element | null = node.parentElement;
              if (!parent) break;
              const current: Element = node;
              const siblings = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
              parts.unshift(`${tag}:nth-of-type(${siblings.indexOf(current) + 1})`);
              node = parent;
            }
            if (!parts.includes('body') && node !== document.documentElement) parts.unshift('body');
            return parts.join(' > ') || 'body';
          };
          const result: Array<string | null> = new Array(length).fill(null);
          for (let i = 0; i < length; i++) {
            const el = items[i];
            if (el) result[i] = cssPath(el);
          }
          return result;
        },
        backendIds.length
      )) as Array<string | null>;

      for (const { item, handle } of pairs) {
        out[item.index] = {
          handle,
          nodeId: item.nodeId,
          backendNodeId: backendIds[item.index]!,
          selector: selectors[item.index] ?? null,
        };
      }
    } finally {
      await arrayHandle.dispose().catch(() => undefined);
    }
    return out;
  } catch (cause) {
    for (const handle of ownedHandles) await handle.dispose().catch(() => undefined);
    throw cause;
  } finally {
    await deleteGlobal(page, key);
    await cdp.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => undefined);
  }
}
