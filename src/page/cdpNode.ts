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

/** 按 AX 树给出的 backendNodeId 直接解析元素，避免全量 DOM 路径序列化与索引竞态。 */
export async function elementsForBackendIds(
  page: Page,
  cdp: CDPSession,
  backendIds: Array<number | null>
): Promise<Array<ElementHandle | null>> {
  const out: Array<ElementHandle | null> = backendIds.map(() => null);
  const pending = backendIds
    .map((backendNodeId, index) => ({ backendNodeId, index }))
    .filter((item): item is { backendNodeId: number; index: number } => item.backendNodeId !== null);
  if (pending.length === 0) return out;

  // AX 提供 backendDOMNodeId，DOM.resolveNode 无需为每批重新获取文档根。
  const key = randomKey('ax');
  const group = key;
  const ownedHandles: ElementHandle[] = [];
  const globalId = await globalObjectId(cdp, group);

  try {
    const resolved = await Promise.all(pending.map(async ({ backendNodeId, index }) => {
      try {
        const { object } = await cdp.send('DOM.resolveNode', { backendNodeId, objectGroup: group });
        return object.objectId && object.subtype !== 'null' ? { index, objectId: object.objectId } : null;
      } catch {
        return null;
      }
    }));
    const ok = resolved.filter((item) => item !== null);
    if (ok.length === 0) return out;
    await cdp.send('Runtime.callFunctionOn', {
      objectId: globalId,
      functionDeclaration: 'function(k, ...els) { globalThis[k] = els; }',
      arguments: [{ value: key }, ...ok.map(({ objectId }) => ({ objectId }))],
      objectGroup: group,
      returnByValue: true,
    });
    const arrayHandle = await page.evaluateHandle((name) => (globalThis as Record<string, unknown>)[name], key);
    try {
      for (const [key, property] of await arrayHandle.getProperties()) {
        const entry = ok[Number(key)];
        const handle = property.asElement();
        if (entry && handle) {
          ownedHandles.push(handle);
          out[entry.index] = handle;
        } else {
          await property.dispose().catch(() => undefined);
        }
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
