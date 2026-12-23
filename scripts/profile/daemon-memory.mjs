/**
 * daemon 内存基准（对齐 chrome-devtools-mcp 的 profile_mcp.ts 思路）：
 * 启动独立 session 的后台 daemon → 预热 → 记录 baseline RSS → N 轮 invoke_tool/status
 * → 记录 final RSS。堆/常驻内存增长超过阈值（默认 10%）时以非零退出码失败，防止常驻
 * daemon 在跨命令复用时悄悄累积会话/结果对象。
 *
 * 运行：
 *   node scripts/profile/daemon-memory.mjs [--iterations 60] [--warmup-iterations 10]
 *     [--threshold-percentage 10] [--output-dir <dir>]
 *
 * 依赖先执行 `pnpm run build`（npm script test:memory 已包含）。
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '../..');
const CLI_BIN = process.env.SIYUAN_DEVTOOLS_CLI_BIN ?? path.join(ROOT, 'dist', 'bin', 'siyuan-devtools-cli.js');
const APP_NAME = 'siyuan-devtools-mcp';
const IS_WINDOWS = os.platform() === 'win32';
const MiB = 1024 * 1024;

function runtimeHome(sessionId) {
  const name = `${APP_NAME}-${sessionId}`;
  if (IS_WINDOWS) return path.join(os.tmpdir(), name);
  if (process.env.XDG_RUNTIME_DIR) return path.join(process.env.XDG_RUNTIME_DIR, name);
  return path.join('/tmp', `${name}-${os.userInfo().uid}`);
}

function socketPathFor(sessionId) {
  if (IS_WINDOWS) {
    const username = os.userInfo().username.replace(/[^a-zA-Z0-9._-]/g, '_');
    return `\\\\.\\pipe\\${APP_NAME}-${username}-${sessionId}`;
  }
  return path.join(runtimeHome(sessionId), 'server.sock');
}

function runCli(args, timeout = 30_000) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
  });
}

function readDaemonPid(sessionId) {
  const pidFile = path.join(runtimeHome(sessionId), 'daemon.pid');
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const record = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      if (Number.isInteger(record.pid) && record.pid > 0) return record.pid;
    } catch {
      // daemon 可能还没写完 pid 文件
    }
    spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 100)']);
  }
  throw new Error(`无法读取 daemon pid 文件: ${pidFile}`);
}

function sendToDaemon(socketPath, command) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`daemon 请求超时: ${command.method}`));
    }, 10_000);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(command)}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buffer.slice(0, newline)));
      } catch (error) {
        reject(error);
      } finally {
        socket.end();
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function daemonRequests(iteration) {
  return [
    { method: 'invoke_tool', tool: 'list_pages', args: {} },
    { method: 'status' },
    // 错误路径也要覆盖：不存在的 pageId 走工具错误映射，daemon 仍然返回 success 包裹的结果。
    { method: 'invoke_tool', tool: 'list_dialogs', args: { pageId: 999_999 + iteration } },
  ];
}

function readRssBytes(pid) {
  if (process.platform === 'linux') {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    if (!match) throw new Error(`无法从 /proc/${pid}/status 读取 VmRSS`);
    return Number(match[1]) * 1024;
  }
  if (process.platform === 'win32') {
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`],
      { encoding: 'utf8', timeout: 15_000 }
    );
    const value = Number(result.stdout.trim());
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`无法读取进程 ${pid} 的 WorkingSet64: ${result.stderr || result.stdout}`);
    }
    return value;
  }
  const result = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 10_000 });
  const value = Number(result.stdout.trim());
  if (!Number.isFinite(value) || value <= 0) throw new Error(`无法读取进程 ${pid} 的 RSS`);
  return value * 1024;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function measureRss(pid) {
  const samples = [];
  for (let index = 0; index < 3; index += 1) samples.push(readRssBytes(pid));
  return Math.round(median(samples));
}

function formatBytes(bytes) {
  const sign = bytes < 0 ? '-' : '+';
  return `${sign}${(Math.abs(bytes) / MiB).toFixed(2)} MiB`;
}

function usage() {
  console.log(`用法: node scripts/profile/daemon-memory.mjs [options]

选项:
  --iterations <n>             测量迭代次数（默认 60）
  --warmup-iterations <n>      预热迭代次数（默认 10）
  --threshold-percentage <n>   RSS 增长阈值百分比，超过则失败（默认 10）
  --output-dir <dir>           把测量报告写入 <dir>/daemon-memory.json
  --help                       显示帮助`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      iterations: { type: 'string', default: '60' },
      'warmup-iterations': { type: 'string', default: '10' },
      'threshold-percentage': { type: 'string', default: '10' },
      'output-dir': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    usage();
    return 0;
  }
  const iterations = Number(values.iterations);
  const warmupIterations = Number(values['warmup-iterations']);
  const thresholdPercentage = Number(values['threshold-percentage']);
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error('--iterations 必须是正整数');
  if (!Number.isInteger(warmupIterations) || warmupIterations < 0) throw new Error('--warmup-iterations 必须是非负整数');
  if (!Number.isFinite(thresholdPercentage) || thresholdPercentage < 0) {
    throw new Error('--threshold-percentage 必须是非负数');
  }
  if (!fs.existsSync(CLI_BIN)) {
    throw new Error(`找不到 CLI 产物 ${CLI_BIN}，请先运行 pnpm run build`);
  }

  const sessionId = randomUUID();
  const socketPath = socketPathFor(sessionId);
  let pid = null;
  let started = false;
  const measurements = [];
  let baseline = null;
  let final = null;

  try {
    const start = runCli(['start', '--session-id', sessionId]);
    if (start.status !== 0) {
      throw new Error(`daemon 启动失败 (exit ${start.status}): ${start.stderr || start.stdout}`);
    }
    started = true;
    pid = readDaemonPid(sessionId);
    console.log(`[daemon-memory] session=${sessionId} pid=${pid}`);

    const runIteration = async (label, index) => {
      for (const request of daemonRequests(index)) {
        const response = await sendToDaemon(socketPath, request);
        if (!response || response.success !== true) {
          throw new Error(`${label} 请求失败 (${request.method}): ${JSON.stringify(response)}`);
        }
      }
    };

    for (let index = 1; index <= warmupIterations; index += 1) {
      await runIteration('warmup', index);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    baseline = measureRss(pid);
    measurements.push({ label: 'baseline', rssBytes: baseline, timestamp: new Date().toISOString() });

    for (let index = 1; index <= iterations; index += 1) {
      await runIteration('measured', index);
      if (index === iterations) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        final = measureRss(pid);
        measurements.push({ label: `iteration-${index}`, rssBytes: final, timestamp: new Date().toISOString() });
      }
    }

    const growthBytes = final - baseline;
    const growthPercentage = baseline > 0 ? (growthBytes / baseline) * 100 : 0;
    const exceededThreshold = growthBytes > 0 && growthPercentage > thresholdPercentage;
    const summary =
      `[daemon-memory] baseline ${(baseline / MiB).toFixed(2)} MiB → final ${(final / MiB).toFixed(2)} MiB, ` +
      `growth ${formatBytes(growthBytes)} (${growthPercentage >= 0 ? '+' : ''}${growthPercentage.toFixed(2)}%), ` +
      `threshold ${thresholdPercentage}%`;

    const report = {
      sessionId,
      pid,
      iterations,
      warmupIterations,
      thresholdPercentage,
      baseline,
      final,
      growthBytes,
      growthPercentage,
      exceededThreshold,
      measurements,
    };
    if (values['output-dir']) {
      fs.mkdirSync(values['output-dir'], { recursive: true });
      const reportPath = path.join(values['output-dir'], 'daemon-memory.json');
      fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
      console.log(`[daemon-memory] report: ${reportPath}`);
    }

    if (exceededThreshold) {
      console.error(`${summary} — FAIL`);
      return 1;
    }
    console.log(`${summary} — PASS`);
    return 0;
  } finally {
    if (started) {
      const stop = runCli(['stop', '--session-id', sessionId], 15_000);
      if (stop.status !== 0) console.error(`[daemon-memory] daemon 停止失败: ${stop.stderr || stop.stdout}`);
    }
    fs.rmSync(runtimeHome(sessionId), { recursive: true, force: true });
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });