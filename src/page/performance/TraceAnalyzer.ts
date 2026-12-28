/**
 * 按次启动离线 trace worker 并在主进程返回有界 JSON 结果。
 * 固定 worker 脚本 URL（src 下 .ts / 构建后 .js），拦截 worker stdout/stderr 防止污染 MCP stdio，超时/取消强制 terminate。
 */
import { Worker } from 'node:worker_threads';
import { EnvironmentError, UserError } from '../../utils/errors.ts';
import type {
  CustomTrackQueryResult,
  InsightDetailProjection,
  TraceSummaryProjection,
} from './traceProjection.ts';
import type {
  TraceCustomTrackQuery,
  TraceWorkerMessage,
  TraceWorkerRequest,
  TraceWorkerResultMap,
} from './traceProtocol.ts';

export type { TraceWorkerRequest } from './traceProtocol.ts';

export function runTraceWorker<R extends TraceWorkerRequest>(
  request: R,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<TraceWorkerResultMap[R['mode']]> {
  const timeoutMs = options.timeoutMs ?? 90_000;
  const workerUrl = new URL(import.meta.url.endsWith('.ts') ? './traceWorker.ts' : './traceWorker.js', import.meta.url);
  return new Promise<TraceWorkerResultMap[R['mode']]>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(workerUrl, {
      workerData: request,
      execArgv: [],
      stdout: true,
      stderr: true,
    });
    let stderrTail = '';

    const cleanup = (terminate: boolean): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
      worker.stdout?.removeAllListeners('data');
      worker.stderr?.removeAllListeners('data');
      worker.stdout?.resume();
      worker.stderr?.resume();
      if (terminate) void worker.terminate().catch(() => undefined);
    };

    const finishOk = (value: TraceWorkerResultMap[R['mode']]): void => {
      if (settled) return;
      settled = true;
      cleanup(true);
      resolve(value);
    };
    const finishErr = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup(true);
      reject(error);
    };

    const onMessage = (raw: unknown): void => {
      // worker 消息只在事件回调入口断言一次协议形状，result 类型按请求 mode 索引。
      const message = raw as TraceWorkerMessage<R['mode']>;
      if (message && message.ok === true) {
        finishOk(message.result);
      } else if (message && message.ok === false) {
        const code = message.error.code || 'TRACE_PARSE_FAILED';
        const text = message.error.message || 'trace 解析失败';
        finishErr(new UserError(`trace 解析失败：${text}`, code));
      } else {
        finishErr(new UserError('trace 解析失败：空响应', 'TRACE_PARSE_FAILED'));
      }
    };
    const onError = (error: Error): void => {
      finishErr(new EnvironmentError(`trace worker 异常：${error.message}${stderrTail ? `（${stderrTail.slice(-300)}）` : ''}`, 'TRACE_WORKER_ERROR'));
    };
    const onExit = (code: number): void => {
      if (!settled) {
        finishErr(new EnvironmentError(`trace worker 提前退出（code=${code}）${stderrTail ? `：${stderrTail.slice(-300)}` : ''}`, 'TRACE_WORKER_EXIT'));
      }
    };
    const timer = setTimeout(() => {
      finishErr(new EnvironmentError(`trace 离线解析超时（${timeoutMs}ms）`, 'TRACE_PARSE_TIMEOUT'));
    }, timeoutMs);
    const onAbort = (): void => {
      finishErr(options.signal?.reason ?? new UserError('请求已取消', 'CANCELLED'));
    };

    worker.stdout?.on('data', () => {
      // 丢弃 worker 内 console.log 输出，防止污染主进程/MCP stdout。
    });
    worker.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
    });
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function analyzeTraceSummary(
  filePath: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<TraceSummaryProjection> {
  return runTraceWorker({ mode: 'summary', filePath }, options);
}

export function analyzeTraceInsight(
  filePath: string,
  insightSetId: string,
  insightName: string,
  options: { signal?: AbortSignal } = {}
): Promise<InsightDetailProjection> {
  return runTraceWorker({ mode: 'insight', filePath, insightSetId, insightName }, options);
}

export function analyzeTraceCustomTrack(
  filePath: string,
  query: TraceCustomTrackQuery,
  options: { signal?: AbortSignal } = {}
): Promise<CustomTrackQueryResult> {
  return runTraceWorker({ mode: 'customTrack', filePath, ...query }, options);
}
