/**
 * 桌面客户端（Electron）冒烟脚本：通过真实 stdio 启动 dist/bin/siyuan-devtools-mcp.js，
 * 先用 launch_client 启动或采纳桌面主窗口，再验证 new_page 复用连接。
 * 运行前请先关闭已有 SiYuan 客户端（单实例锁）；MCP 会用 --remote-debugging-port=0 启动并读取 DevToolsActivePort。
 *
 * 运行：node scripts/electron-smoke.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(import.meta.dirname, '..');
const tempDir = mkdtempSync(join(tmpdir(), 'syd-electron-smoke-'));
// 冒烟脚本会切换主题/密度，显式使用临时工作空间，避免改动用户真实工作空间配置。
const smokeWorkspace = join(tempDir, 'workspace');
// 启动临时工作空间时 SiYuan 会把它写进全局 workspace.json；测试结束后恢复用户原配置。
const workspaceConfigPath = join(process.env.USERPROFILE || process.env.HOME || homedir(), '.config', 'siyuan', 'workspace.json');
const originalWorkspaceConfig = existsSync(workspaceConfigPath) ? readFileSync(workspaceConfigPath) : null;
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
const client = new Client({ name: 'siyuan-devtools-electron-smoke', version: '1.0.0' });

function textOf(result) {
  return (result.content ?? [])
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
}

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    throw new Error(`${name} failed: ${textOf(result)}`);
  }
  return result;
}

async function json(name, args = {}) {
  return JSON.parse(textOf(await call(name, args)));
}

try {
  await client.connect(transport);
  const listed = await client.listTools();
  assert.ok(listed.tools.some((tool) => tool.name === 'launch_client'));
  assert.deepEqual(await json('list_pages'), { pages: [] });

  // new_page 不自动拉起桌面客户端：未运行时应报 CLIENT_NOT_RUNNING，由显式 launch_client 启动。
  const beforeLaunch = await client.callTool({ name: 'new_page', arguments: { workspace: smokeWorkspace } });
  assert.equal(beforeLaunch.isError, true);
  assert.equal(JSON.parse(textOf(beforeLaunch)).code, 'CLIENT_NOT_RUNNING');

  const launched = await json('launch_client', { workspace: smokeWorkspace });
  assert.equal(launched.mode, 'launch');
  assert.match(launched.kernelUrl, /^https?:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(launched.kernelUrl, new URL(launched.page.url).origin);

  // 已连接桌面端后，默认目标 new_page 直接采纳主窗口。
  const created = await json('new_page', { workspace: smokeWorkspace });
  const pageId = created.page.pageId;
  console.log('desktop new_page:', JSON.stringify(created.page));
  assert.equal(created.page.target, 'electron');
  assert.equal(created.page.electronMode, 'launch');
  assert.equal(created.page.frontend, 'app');
  assert.match(created.page.url, /\/stage\/build\/app\//);
  assert.ok(created.page.viewport.width > 0 && created.page.viewport.height > 0);

  // 幂等：再次 new_page 应采纳已有窗口，不重复创建
  const again = await json('new_page', { workspace: smokeWorkspace });
  assert.equal(again.page.pageId, pageId);
  assert.equal((await json('list_pages')).pages.length, 1);

  const snapshot = await call('take_snapshot', { pageId, maxElements: 60 });
  const snapshotText = textOf(snapshot);
  console.log('desktop snapshot lines:', snapshotText.split('\n').length);
  assert.match(snapshotText, /\[uid=\d+_\d+\]/);

  const evaluated = await json('evaluate_script', {
    pageId,
    function:
      '() => ({ title: document.title, w: innerWidth, h: innerHeight, dpr: devicePixelRatio, ready: Boolean(window.siyuan?.isReady), frontend: document.documentElement.getAttribute("data-frontend") })',
  });
  console.log('desktop evaluate:', JSON.stringify(evaluated.result));
  assert.equal(evaluated.result.ready, true);
  assert.ok(evaluated.result.w > 0);

  const emulated = await json('emulate', { pageId, theme: 'dark', density: 'compact' });
  console.log('desktop emulate:', JSON.stringify({ changes: emulated.changes, appearance: emulated.appearance }));
  assert.equal(emulated.appearance.themeMode, 'dark');
  assert.equal(emulated.appearance.uiDensity, 'compact');

  await json('emulate', { pageId, theme: 'light', density: 'default' });

  const resized = await json('resize_page', { pageId, width: 1200, height: 800 });
  console.log('desktop resize:', JSON.stringify(resized));
  assert.ok(resized.viewport.width > 0 && resized.viewport.height > 0);

  const shotPath = join(tempDir, 'desktop.png');
  const shot = await json('take_screenshot', { pageId, filePath: shotPath });
  console.log('desktop screenshot:', JSON.stringify(shot));
  assert.ok(statSync(shotPath).size > 0);

  const consoleMessages = await json('list_console_messages', { pageId, pageSize: 5 });
  assert.equal(typeof consoleMessages.total, 'number');

  // close_page 只解除跟踪，不关闭桌面窗口；再次 new_page 仍能采纳同一窗口
  const closed = await json('close_page', { pageId });
  assert.deepEqual(closed, { closed: pageId, remaining: [] });
  const reAdopted = await json('new_page', { workspace: smokeWorkspace });
  console.log('desktop re-adopt:', JSON.stringify(reAdopted.page));
  assert.equal(reAdopted.page.target, 'electron');
  assert.match(reAdopted.page.url, /\/stage\/build\/app\//);

  console.log('ELECTRON SMOKE OK');
} finally {
  await client.close().catch(() => undefined);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 300));
  if (originalWorkspaceConfig !== null) writeFileSync(workspaceConfigPath, originalWorkspaceConfig);
  else rmSync(workspaceConfigPath, { force: true });
  rmSync(tempDir, { recursive: true, force: true });
}
