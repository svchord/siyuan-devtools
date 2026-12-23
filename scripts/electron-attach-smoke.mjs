/**
 * 桌面客户端 attach 模式冒烟：启动一个带 --remote-debugging-port=0 的 SiYuan 客户端，
 * 写入 DevToolsActivePort 后让 MCP 通过默认流程 attach，验证新窗口/视口/主题/解除跟踪，并确认 MCP 断开不会关闭客户端。
 *
 * 运行前请关闭已有 SiYuan 客户端（单实例锁）。
 * 运行：node scripts/electron-attach-smoke.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(import.meta.dirname, '..');
const executable =
  process.env.SIYUAN_DEVTOOLS_ELECTRON_PATH?.trim() ||
  join(process.env.LOCALAPPDATA ?? '', 'Programs', 'SiYuan', 'SiYuan.exe');
assert.ok(existsSync(executable), `SiYuan desktop executable not found: ${executable}`);

const workspace = mkdtempSync(join(tmpdir(), 'syd-electron-attach-'));
const tempDir = mkdtempSync(join(tmpdir(), 'syd-electron-attach-out-'));
// 启动临时工作空间时 SiYuan 会把它写进全局 workspace.json；测试结束后恢复用户原配置。
const workspaceConfigPath = join(process.env.USERPROFILE || process.env.HOME || homedir(), '.config', 'siyuan', 'workspace.json');
const originalWorkspaceConfig = existsSync(workspaceConfigPath) ? readFileSync(workspaceConfigPath) : null;
const devToolsActivePortPath =
  process.platform === 'win32'
    ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'SiYuan-Electron', 'DevToolsActivePort')
    : process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support', 'SiYuan-Electron', 'DevToolsActivePort')
      : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'SiYuan-Electron', 'DevToolsActivePort');
const originalDevToolsActivePort = existsSync(devToolsActivePortPath) ? readFileSync(devToolsActivePortPath) : null;
const client = new Client({ name: 'siyuan-devtools-electron-attach-smoke', version: '1.0.0' });

function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

function readActivePort() {
  try {
    const [firstLine] = readFileSync(devToolsActivePortPath, 'utf8').split(/\r?\n/);
    const port = Number(firstLine?.trim());
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

async function reachableAppPage(port) {
  if (!port) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(800) });
    if (!response.ok) return false;
    const targets = await response.json();
    return Array.isArray(targets) && targets.some((item) => typeof item?.url === 'string' && item.url.includes('/stage/build/app/'));
  } catch {
    return false;
  }
}

function textOf(result) {
  return (result.content ?? [])
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
}

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} failed: ${textOf(result)}`);
  return result;
}

async function json(name, args = {}) {
  return JSON.parse(textOf(await call(name, args)));
}

let child;
let cdpPort = 0;
try {
  const kernelPort = await findFreePort();
  assert.equal(
    await reachableAppPage(readActivePort()),
    false,
    'DevToolsActivePort points to a running SiYuan app; close existing SiYuan client first'
  );
  rmSync(devToolsActivePortPath, { force: true });
  const spawnEnv = { ...process.env };
  delete spawnEnv.ELECTRON_RUN_AS_NODE;
  child = spawn(
    executable,
    [`--workspace=${workspace}`, `--port=${kernelPort}`, '--remote-debugging-port=0'],
    { stdio: 'ignore', windowsHide: false, env: spawnEnv }
  );
  const deadline = Date.now() + 40_000;
  while (true) {
    const port = readActivePort();
    if (port && (await reachableAppPage(port))) {
      cdpPort = port;
      break;
    }
    if (Date.now() > deadline) throw new Error('SiYuan desktop did not publish a usable DevToolsActivePort');
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 300));
  }
  console.log(`external SiYuan ready, pid: ${child.pid}, cdp port: ${cdpPort}`);

  const env = { ...process.env };
  delete env.SIYUAN_DEVTOOLS_TARGET;
  delete env.SIYUAN_DEVTOOLS_ELECTRON_CDP_URL;
  delete env.SIYUAN_DEVTOOLS_ELECTRON_PORT;
  delete env.SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE;
  delete env.ELECTRON_RUN_AS_NODE;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, 'dist', 'bin', 'siyuan-devtools-mcp.js')],
    cwd: root,
    env,
  });
  await client.connect(transport);

  const created = await json('new_page', {});
  const pageId = created.page.pageId;
  console.log('attach new_page:', JSON.stringify(created.page));
  assert.equal(created.page.target, 'electron');
  assert.equal(created.page.electronMode, 'attach');
  assert.equal(created.page.frontend, 'app');
  assert.match(created.page.url, /\/stage\/build\/app\//);

  const evaluated = await json('evaluate_script', {
    pageId,
    function: '() => ({ ready: Boolean(window.siyuan?.isReady), w: innerWidth, h: innerHeight, dpr: devicePixelRatio })',
  });
  console.log('attach evaluate:', JSON.stringify(evaluated.result));
  assert.equal(evaluated.result.ready, true);

  const resized = await json('resize_page', { pageId, width: 1100, height: 760 });
  console.log('attach resize:', JSON.stringify(resized));
  assert.ok(resized.viewport.width > 0 && resized.viewport.height > 0);

  const emulated = await json('emulate', { pageId, theme: 'dark', density: 'compact' });
  console.log('attach emulate:', JSON.stringify({ changes: emulated.changes, appearance: emulated.appearance }));
  assert.equal(emulated.appearance.themeMode, 'dark');
  assert.equal(emulated.appearance.uiDensity, 'compact');
  await json('emulate', { pageId, theme: 'light', density: 'default' });

  const shotPath = join(tempDir, 'attach.png');
  const shot = await json('take_screenshot', { pageId, filePath: shotPath });
  assert.ok(statSync(shotPath).size > 0);
  console.log('attach screenshot bytes:', shot.bytes);

  // close_page 只解除跟踪，不关闭客户端窗口
  const closed = await json('close_page', { pageId });
  assert.deepEqual(closed, { closed: pageId, remaining: [] });
  assert.equal(await reachableAppPage(cdpPort), true, 'close_page must not close the attached desktop app');

  const reopened = await json('new_page', {});
  assert.equal(reopened.page.target, 'electron');
  assert.equal(reopened.page.electronMode, 'attach');
  console.log('attach re-adopt:', JSON.stringify(reopened.page));

  // MCP 断开连接后，用户客户端必须还活着
  await client.close();
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 800));
  assert.equal(await reachableAppPage(cdpPort), true, 'MCP disconnect must not close the attached desktop app');
  assert.equal(child.exitCode, null, 'attached SiYuan process must still be running after MCP disconnect');

  console.log('ELECTRON ATTACH SMOKE OK');
} finally {
  await client.close().catch(() => undefined);
  if (child?.pid) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  }
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  if (originalWorkspaceConfig !== null) writeFileSync(workspaceConfigPath, originalWorkspaceConfig);
  else rmSync(workspaceConfigPath, { force: true });
  if (originalDevToolsActivePort !== null) writeFileSync(devToolsActivePortPath, originalDevToolsActivePort);
  else rmSync(devToolsActivePortPath, { force: true });
  rmSync(workspace, { recursive: true, force: true });
  rmSync(tempDir, { recursive: true, force: true });
}