/**
 * 安装态 Trace Worker 冒烟：直接加载指定已安装包内的编译产物 TraceAnalyzer.js，
 * 触发真实 traceWorker.js（并加载同安装包内的 @paulirish/trace_engine）解析测试夹具。
 *
 * 只接受显式传入的安装包绝对路径；拒绝缺参/相对路径/仓库根目录，绝不回落到工作树 dist 或 TS 源码。
 * 由 CI 安装态冒烟步骤调用，也可在本地打包安装后手动执行。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const WORKSPACE_ROOT = fs.realpathSync(path.resolve(import.meta.dirname, '..'));
const TIMEOUT_MS = 60_000;

async function main() {
  const arg = process.argv[2];
  if (!arg || !path.isAbsolute(arg)) {
    throw new Error('必须传入安装包绝对根路径，例如 <consumer>/node_modules/siyuan-devtools');
  }
  const packageRoot = path.resolve(arg);
  if (fs.realpathSync(packageRoot) === WORKSPACE_ROOT) {
    throw new Error(`拒绝使用仓库工作树根目录（非安装包路径）：${packageRoot}`);
  }

  const packageJsonPath = path.join(packageRoot, 'package.json');
  const analyzerPath = path.join(packageRoot, 'dist', 'page', 'performance', 'TraceAnalyzer.js');
  const workerPath = path.join(packageRoot, 'dist', 'page', 'performance', 'traceWorker.js');
  for (const required of [packageJsonPath, analyzerPath, workerPath]) {
    assert.ok(fs.existsSync(required), `安装包缺少必要文件：${required}`);
  }
  assert.equal(JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).name, 'siyuan-devtools');

  const fixturePath = path.resolve(import.meta.dirname, '..', 'tests', 'fixtures', 'trace-sample.json.gz');
  assert.ok(fs.existsSync(fixturePath), `缺少 trace 夹具：${fixturePath}`);

  const mod = await import(pathToFileURL(analyzerPath).href);
  assert.equal(typeof mod.analyzeTraceSummary, 'function', '安装包 TraceAnalyzer.js 未导出 analyzeTraceSummary');

  const summary = await mod.analyzeTraceSummary(fixturePath, { timeoutMs: TIMEOUT_MS });
  assert.ok(summary.traceEventCount > 100, `traceEventCount 应 >100，实际 ${summary.traceEventCount}`);
  assert.ok(summary.bounds?.range > 0, `bounds.range 应 >0，实际 ${summary.bounds?.range}`);
  assert.ok(summary.insightSetsTotal > 0, `insightSetsTotal 应 >0，实际 ${summary.insightSetsTotal}`);
  assert.ok(
    Array.isArray(summary.customTracks) && summary.customTracks.some((track) => track.trackName === 'shared-name'),
    `customTracks 应包含 shared-name，实际 ${JSON.stringify(summary.customTracks)}`
  );

  console.log(
    `installed trace worker OK: traceEventCount=${summary.traceEventCount}, bounds.range=${summary.bounds.range}, ` +
      `insightSetsTotal=${summary.insightSetsTotal}, customTracks=${summary.customTracks.length} tracks (含 shared-name)`
  );
}

main().catch((error) => {
  console.error('installed trace worker smoke FAILED:', error);
  process.exit(1);
});
