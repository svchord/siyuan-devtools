/** MCP CLI 产物冒烟：--help、--version、配置文件错误路径。 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..', '..');
const bin = process.env.SIYUAN_DEVTOOLS_MCP_BIN ?? join(root, 'dist', 'bin', 'siyuan-devtools-mcp.js');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };

describe('MCP CLI built artifact', () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'syd-mcp-cli-smoke-'));
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function run(args: string[]) {
    return spawnSync(process.execPath, [bin, ...args], {
      cwd: tempDir,
      encoding: 'utf8',
      timeout: 10_000,
    });
  }

  it('--help 打印对齐后的启动参数并正常退出', () => {
    const result = run(['--help']);
    expect(result.status, result.stderr).toBe(0);
    for (const flag of ['--target', '--headless', '--port', '--url', '--viewport', '--workspace', '--log-file', '--config']) {
      expect(result.stdout).toContain(flag);
    }
  });

  it('--version 打印版本号', () => {
    const result = run(['--version']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(pkg.version);
  });

  it('非法配置以非零退出并输出错误', () => {
    const result = run(['--target', 'safari']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Invalid values|target/);
  });

  it('--log-file 写入启动日志并在 stdin 关闭后清理退出', async () => {
    const logPath = join(tempDir, 'nested', 'syd.log');
    const child = spawn(process.execPath, [bin, '--log-file', logPath], {
      cwd: tempDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    try {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        if (existsSync(logPath) && readFileSync(logPath, 'utf8').includes('MCP server connected')) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const started = readFileSync(logPath, 'utf8');
      expect(started, stderr).toContain('Starting SiYuan DevTools MCP Server');
      expect(started).toContain('MCP server connected');
      child.stdin.end();
      const code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('MCP process did not exit after stdin end')), 8_000);
        child.once('exit', (exitCode) => {
          clearTimeout(timer);
          resolve(exitCode);
        });
      });
      expect(code).toBe(0);
      expect(readFileSync(logPath, 'utf8')).toContain('Shutting down (stdin');
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });
});