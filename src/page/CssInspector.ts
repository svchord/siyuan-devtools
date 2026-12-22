/** 计算样式与伪元素盒模型读取（伪元素几何需要 CDP）。 */
import type { CDPSession, Page } from 'playwright-core';
import { readElementStyles } from '../page-scripts/index.ts';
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

function boxesClose(left: StyleBox, right: StyleBox): boolean {
  const tolerance = 0.5;
  return (
    Math.abs(left.x - right.x) <= tolerance &&
    Math.abs(left.y - right.y) <= tolerance &&
    Math.abs(left.width - right.width) <= tolerance &&
    Math.abs(left.height - right.height) <= tolerance
  );
}

export class CssInspector {
  readonly #page: Page;
  readonly #resolver: ElementResolver;
  #cdp: CDPSession | null = null;

  constructor(page: Page, resolver: ElementResolver) {
    this.#page = page;
    this.#resolver = resolver;
  }

  private async ensureCdp(): Promise<CDPSession> {
    if (!this.#cdp) this.#cdp = await this.#page.context().newCDPSession(this.#page);
    return this.#cdp;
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
      const { root } = await cdp.send('DOM.getDocument', { depth: 0, pierce: true });
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
      if (!nodeId) return { found: false, box: null };
      const { node } = await cdp.send('DOM.describeNode', { nodeId, depth: 0 });
      const pseudoNode = node.pseudoElements?.find((candidate) => candidate.pseudoType === pseudo);
      if (!pseudoNode) return { found: false, box: null };
      const { quads } = await cdp.send('DOM.getContentQuads', { backendNodeId: pseudoNode.backendNodeId });
      return { found: true, box: boxFromQuads(quads) };
    } catch (cause) {
      throw new UserError(`读取伪元素 ::${pseudo} 盒模型失败：${describeError(cause)}`, 'PAGE_ACTION_FAILED');
    }
  }

  async getStyles(args: Omit<CssStylesArgs, 'pageId'>, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const target = await this.#resolver.resolveTarget({ uid: args.uid, selector: args.selector });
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
    return {
      ...result,
      box,
      visible,
      target: { ...(args.uid ? { uid: args.uid } : {}), ...(args.selector ? { selector: args.selector } : {}) },
    };
  }

  async dispose(): Promise<void> {
    const cdp = this.#cdp;
    this.#cdp = null;
    if (cdp) await cdp.detach().catch(() => undefined);
  }
}