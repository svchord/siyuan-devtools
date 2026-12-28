/** evaluate_script：function / script 两种模式都在页面侧编译求值，统一走 PageActionRunner 收集反馈。 */
import type { ElementHandle, JSHandle, Page } from 'playwright-core';
import type { OperationOptions } from '../../types.ts';
import type { EvaluateScriptArgs } from '../../tools/schemas/input.ts';
import { settle } from '../../page-scripts/index.ts';
import { UserError, describeError } from '../../utils/errors.ts';
import type { ElementResolver } from '../ElementResolver.ts';
import { dialogPolicy, formatActionFeedback, type PageActionRunner } from './PageActionRunner.ts';

export interface ScriptEvaluatorOptions {
  page: Page;
  resolver: ElementResolver;
  actionRunner: PageActionRunner;
  waitForDomStable: (options: { signal?: AbortSignal }) => Promise<void>;
}

export class ScriptEvaluator {
  readonly #page: Page;
  readonly #resolver: ElementResolver;
  readonly #actionRunner: PageActionRunner;
  readonly #waitForDomStable: ScriptEvaluatorOptions['waitForDomStable'];

  constructor(options: ScriptEvaluatorOptions) {
    this.#page = options.page;
    this.#resolver = options.resolver;
    this.#actionRunner = options.actionRunner;
    this.#waitForDomStable = options.waitForDomStable;
  }

  async evaluate(
    args: EvaluateScriptArgs,
    options: OperationOptions = {}
  ): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const format = args.format ?? 'function';
    const source = args.function.trim();
    if (!source) throw new UserError('evaluate_script 需要非空的 function 参数', 'INVALID_ARGUMENT');
    const waitStable = args.waitForStableDom !== false;
    if (waitStable) await this.#waitForDomStable(options.signal ? { signal: options.signal } : {});
    try {
      const { value, feedback } = await this.#actionRunner.run(
        async () => {
          if (format === 'script') {
            if (args.args?.length) throw new UserError('format=script 不支持 args', 'INVALID_ARGUMENT');
            const expression = `(async () => {${source}\n})()`;
            try {
              // 直接在页面侧编译执行，避免 Node 与浏览器 V8 版本差异造成误判，也不做 Node 预编译双编译。
              return await this.#page.evaluate(expression);
            } catch (cause) {
              if (/SyntaxError/.test(describeError(cause))) {
                throw new UserError(`脚本语法错误：${describeError(cause)}`, 'INVALID_SCRIPT');
              }
              throw cause;
            }
          }

          // 在页面里把源码求值成函数（Node 侧不编译也不执行用户表达式），再用真实元素句柄调用。
          let fnHandle: JSHandle;
          try {
            fnHandle = await this.#page.evaluateHandle(`(\n${source}\n)`);
          } catch (cause) {
            if (/SyntaxError/.test(describeError(cause))) {
              throw new UserError(`函数语法错误：${describeError(cause)}`, 'INVALID_SCRIPT');
            }
            throw cause;
          }
          try {
            const kind = await fnHandle.evaluate((fn: unknown) => typeof fn);
            if (kind !== 'function') {
              throw new UserError('format=function 时 function 必须是函数表达式，如 (el) => el.textContent', 'INVALID_SCRIPT');
            }
            const handles: ElementHandle[] = [];
            for (const uid of args.args ?? []) handles.push(await this.#resolver.resolveElementHandle(uid));
            if (handles.length === 0) {
              return await this.#page.evaluate((fn: () => unknown) => fn(), fnHandle as unknown as () => unknown);
            }
            if (handles.length === 1) {
              return await this.#page.evaluate(
                ([fn, arg]: [(value: unknown) => unknown, unknown]) => fn(arg),
                [fnHandle, handles[0]] as unknown as [(value: unknown) => unknown, unknown]
              );
            }
            return await this.#page.evaluate(
              ([fn, values]: [(...params: unknown[]) => unknown, unknown[]]) => fn(...values),
              [fnHandle, handles] as unknown as [(...params: unknown[]) => unknown, unknown[]]
            );
          } finally {
            await fnHandle.dispose().catch(() => undefined);
          }
        },
        { waitFor: 'none', dialog: dialogPolicy(args), ...(options.signal ? { signal: options.signal } : {}) }
      );
      if (waitStable) await this.#page.evaluate(settle);
      options.signal?.throwIfAborted();
      return { result: value ?? null, ...formatActionFeedback(feedback) };
    } catch (cause) {
      if (cause instanceof UserError) throw cause;
      if (options.signal?.aborted) throw cause;
      throw new UserError(`脚本执行失败：${describeError(cause)}`, 'SCRIPT_ERROR');
    }
  }
}
