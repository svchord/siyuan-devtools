/** take_screenshot：目标解析与校验、DOM/视觉落定、经 PageDriver 截图并按 PathPolicy 写盘。 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Page } from 'playwright-core';
import type { DriverScreenshotTarget, PageDriver } from '../../drivers/PageDriver.ts';
import { settle } from '../../page-scripts/index.ts';
import type { OperationOptions, ScreenshotResult } from '../../types.ts';
import type { ScreenshotArgs } from '../../tools/schemas/inspection.ts';
import { UserError } from '../../utils/errors.ts';
import type { PathPolicy } from '../../utils/path-policy.ts';
import type { ElementResolver } from '../ElementResolver.ts';

export interface PageScreenshotOptions {
  page: Page;
  driver: Pick<PageDriver, 'screenshot'>;
  resolver: ElementResolver;
  pathPolicy: PathPolicy;
  waitForDomStable: (options: { signal?: AbortSignal }) => Promise<void>;
}

export class PageScreenshot {
  readonly #page: Page;
  readonly #driver: PageScreenshotOptions['driver'];
  readonly #resolver: ElementResolver;
  readonly #pathPolicy: PathPolicy;
  readonly #waitForDomStable: PageScreenshotOptions['waitForDomStable'];

  constructor(options: PageScreenshotOptions) {
    this.#page = options.page;
    this.#driver = options.driver;
    this.#resolver = options.resolver;
    this.#pathPolicy = options.pathPolicy;
    this.#waitForDomStable = options.waitForDomStable;
  }

  async take(args: ScreenshotArgs, options: OperationOptions = {}): Promise<ScreenshotResult> {
    options.signal?.throwIfAborted();
    const format = args.format ?? 'png';
    // 保留显式非空字符串（含纯空白 selector）走目标解析并报 INVALID_TARGET 的行为。
    const hasTarget = Boolean(args.uid || args.selector || args.blockId || args.dataType || args.dataSubtype);
    const target = hasTarget ? await this.#resolver.resolveTarget(args) : null;
    if (target && args.fullPage) {
      throw new UserError('fullPage 只适用于整页截图，不能和 uid/selector/语义定位同时使用', 'INVALID_ARGUMENT');
    }
    const quality = args.quality;
    if (quality !== undefined && (!Number.isInteger(quality) || quality < 0 || quality > 100)) {
      throw new UserError(`quality 必须是 0–100 的整数：${quality}`, 'INVALID_ARGUMENT');
    }
    if (format === 'png' && quality !== undefined) {
      throw new UserError('quality 只适用于 jpeg 截图', 'INVALID_ARGUMENT');
    }
    let filePath: string | null = null;
    if (args.filePath) {
      filePath = this.#pathPolicy.resolve(args.filePath);
      await mkdir(dirname(filePath), { recursive: true });
    }
    await this.#waitForDomStable(options.signal ? { signal: options.signal } : {});
    await this.#page.evaluate(settle);
    options.signal?.throwIfAborted();
    const shotTarget: DriverScreenshotTarget | null =
      target === null
        ? null
        : target.kind === 'snapshot'
          ? { kind: 'snapshot', handle: target.handle }
          : { kind: 'selector', locator: target.locator };
    const buffer = await this.#driver.screenshot(shotTarget, {
      ...(args.fullPage === undefined ? {} : { fullPage: args.fullPage }),
      format,
      ...(quality === undefined ? {} : { quality }),
      ...(args.omitBackground === undefined ? {} : { omitBackground: args.omitBackground }),
    });
    if (filePath) await writeFile(filePath, buffer);
    options.signal?.throwIfAborted();
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    return { buffer, mimeType, filePath, bytes: buffer.length };
  }
}
