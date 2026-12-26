/** 构建后的 MCP 启动 Node 执行临时目录中的 serve 脚本，检查真实 HTTP 请求和子进程退出。 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..', '..');
const bin = process.env.SIYUAN_DEVTOOLS_MCP_BIN ?? path.join(root, 'dist', 'bin', 'siyuan-devtools-mcp.js');

interface CleanupItem {
  close: () => Promise<unknown> | void;
}

const cleanupStack: CleanupItem[] = [];
afterEach(async () => {
  while (cleanupStack.length > 0) {
    const item = cleanupStack.pop()!;
    await Promise.race([
      Promise.resolve().then(() => item.close()),
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ]).catch(() => undefined);
  }
});

function writeFakeKernel(dir: string) {
  writeFileSync(path.join(dir, 'serve'), `
  const http = require('node:http');
  const argv = process.argv;
  const port = Number(argv[argv.indexOf('--port') + 1]);
  const ws = argv[argv.indexOf('--workspace') + 1];
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.includes('/api/system/exit')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json' || body !== '{}') {
        res.end(JSON.stringify({ code: -1, msg: 'expected JSON body' }));
        return;
      }
      require('node:fs').writeFileSync('exited', 'ok');
      res.end(JSON.stringify({ code: 0 }));
      setTimeout(() => process.exit(0), 20);
      return;
    }
    if (req.url.includes('/api/system/getWorkspaceInfo')) {
      res.end(JSON.stringify({ code: 0, data: { workspaceDir: ws } }));
      return;
    }
    res.end(JSON.stringify({ code: 0, status: 'ok' }));
  });
  server.listen(port, '127.0.0.1');
  `);
}

function createSourceWorkspace(dir: string): string {
  const source = path.join(dir, 'source-ws');
  mkdirSync(path.join(source, 'conf'), { recursive: true });
  writeFileSync(
    path.join(source, 'conf', 'conf.json'),
    JSON.stringify({ sync: { enabled: true }, uiLayout: { a: 1 }, accessAuthCode: 'secret', appearance: { mode: 1 } }),
    'utf8'
  );
  mkdirSync(path.join(source, 'data', 'storage', 'petal'), { recursive: true });
  writeFileSync(path.join(source, 'data', 'storage', 'petal', 'petals.json'), '[]', 'utf8');
  return source;
}

async function connectSandboxMcp(dir: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, '--kernel-path', process.execPath],
    cwd: dir,
  });
  const client = new Client({ name: 'siyuan-devtools-sandbox-smoke', version: '1.0.0' });
  await client.connect(transport);
  cleanupStack.push({ close: () => client.close() });
  return client;
}

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
  const text = content.map((item) => item.text ?? '').join('\n');
  if (result.isError) throw new Error(`${name} failed: ${text}`);
  return JSON.parse(text);
}

describe('sandbox built artifact lifecycle (fake kernel child process)', () => {
  it('sandbox_start 真实拉起子进程内核并通过归属校验，sandbox_stop 停进程删目录且幂等', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'syd-sandbox-smoke-'));
    cleanupStack.push({ close: () => rmSync(dir, { recursive: true, force: true }) });
    writeFakeKernel(dir);
    const source = createSourceWorkspace(dir);
    const client = await connectSandboxMcp(dir);

    const started = await callJson(client, 'sandbox_start', {
      kind: 'theme',
      packageName: 'smoke-theme',
      sourceWorkspace: source,
    });
    expect(started.sandboxId).toBeTruthy();
    expect(started.port).toBeGreaterThan(0);
    expect(started.frontendUrl).toBe(`${started.kernelUrl}/stage/build/desktop/`);
    expect(started.env.SIYUAN_PORT).toBe(String(started.port));
    expect(started.watchCommand).toContain('pnpm vite build --watch');

    const wsDir = started.workspaceDir;
    expect(existsSync(wsDir)).toBe(true);
    const conf = JSON.parse(readFileSync(path.join(wsDir, 'conf', 'conf.json'), 'utf8'));
    expect(conf.sync.enabled).toBe(false);
    expect(conf.accessAuthCode).toBe('');

    // 真实子进程确实在响应 HTTP
    const resp = await fetch(`${started.kernelUrl}/api/system/getWorkspaceInfo`, { method: 'POST' });
    expect(resp.status).toBe(200);

    const stopped = await callJson(client, 'sandbox_stop', { sandboxId: started.sandboxId });
    expect(stopped).toMatchObject({ stopped: true, cleanupPending: false });
    expect(existsSync(wsDir)).toBe(false);
    expect(readFileSync(path.join(dir, 'exited'), 'utf8')).toBe('ok');

    // 内核进程确实退出（连接拒绝而不是还在监听）
    await expect(
      fetch(`${started.kernelUrl}/api/system/status`, { signal: AbortSignal.timeout(2_000) })
    ).rejects.toThrow();

    const again = await callJson(client, 'sandbox_stop', { sandboxId: started.sandboxId });
    expect(again).toMatchObject({ alreadyStopped: true });
  });

  it('不显式 sandbox_stop 时，关闭 MCP 客户端连接也会自动停止沙盒子进程并清理目录', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'syd-sandbox-close-'));
    cleanupStack.push({ close: () => rmSync(dir, { recursive: true, force: true }) });
    writeFakeKernel(dir);
    const source = createSourceWorkspace(dir);
    const client = await connectSandboxMcp(dir);

    const started = await callJson(client, 'sandbox_start', {
      kind: 'plugin',
      packageName: 'smoke-plugin',
      sourceWorkspace: source,
    });
    const wsDir = started.workspaceDir;
    expect(existsSync(wsDir)).toBe(true);
    const resp = await fetch(`${started.kernelUrl}/api/system/getWorkspaceInfo`, { method: 'POST' });
    expect(resp.status).toBe(200);

    // 关闭 MCP stdio 连接（触发服务端 stdin end 清理钩子）
    await client.close();

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && existsSync(wsDir)) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(existsSync(wsDir)).toBe(false);
    expect(readFileSync(path.join(dir, 'exited'), 'utf8')).toBe('ok');

    // 子进程内核也随 MCP 退出被停掉（不会成为孤儿继续监听）
    await expect(
      fetch(`${started.kernelUrl}/api/system/status`, { signal: AbortSignal.timeout(2_000) })
    ).rejects.toThrow();
  });
});
