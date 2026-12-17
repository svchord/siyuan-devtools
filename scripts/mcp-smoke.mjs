/**
 * 本地冒烟脚本：通过真实 stdio 启动 dist/bin/siyuan-devtools-mcp.js，对运行中的思源执行一轮
 * MCP 工具调用。只用于开发验证，不参与 vitest。
 *
 * 运行：node scripts/mcp-smoke.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(import.meta.dirname, '..');
const tempDir = mkdtempSync(join(tmpdir(), 'syd-mcp-smoke-'));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(root, 'dist', 'bin', 'siyuan-devtools-mcp.js')],
  cwd: root,
  env: { ...process.env, SIYUAN_PORT: process.env.SIYUAN_PORT ?? '6806' },
});
const client = new Client({ name: 'siyuan-devtools-smoke', version: '1.0.0' });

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
  console.log('tools:', listed.tools.length);
  assert.equal(listed.tools.length, 18);

  assert.deepEqual(await json('list_pages'), { pages: [] });

  const created = await json('new_page', { frontend: 'desktop' });
  const pageId = created.page.pageId;
  console.log('new_page:', JSON.stringify(created.page));
  assert.equal(created.page.frontend, 'desktop');

  const snapshot = await call('take_snapshot', { pageId, maxElements: 60 });
  const snapshotText = textOf(snapshot);
  console.log('snapshot lines:', snapshotText.split('\n').length);
  console.log(snapshotText.split('\n').slice(0, 8).join('\n'));
  assert.match(snapshotText, /\[uid=e\d+\]/);
  const uid = /\[uid=(e\d+)\]/.exec(snapshotText)?.[1];
  assert.ok(uid, 'snapshot should include a uid');

  const styles = await json('get_css_styles', {
    pageId,
    selector: 'html',
    computedProperties: ['--b3-theme-background'],
    customProperties: ['--b3-theme-background', '--b3-theme-on-background'],
  });
  console.log('styles html:', JSON.stringify({ computed: styles.computed, custom: styles.customProperties }));
  assert.ok(styles.computed['background-color']);

  const hover = await json('hover', { pageId, uid });
  assert.equal(hover.ok, true);

  const evaluated = await json('evaluate_script', {
    pageId,
    function: '() => ({ title: document.title, w: innerWidth, dpr: devicePixelRatio, frontend: document.documentElement.getAttribute("data-frontend") })',
  });
  console.log('evaluate:', JSON.stringify(evaluated.result));
  assert.equal(evaluated.result.w, 1600);
  assert.equal(evaluated.result.dpr, 1);

  const evaluatedArgs = await json('evaluate_script', {
    pageId,
    function: '(el) => ({ tag: el.tagName, text: (el.textContent || "").slice(0, 30) })',
    args: [uid],
  });
  console.log('evaluate args:', JSON.stringify(evaluatedArgs.result));
  assert.ok(evaluatedArgs.result.tag);

  const snapshotUids = [...snapshotText.matchAll(/\[uid=(e\d+)\]/g)].map((match) => match[1]);
  assert.ok(snapshotUids.length >= 2, 'snapshot should include at least two uids');
  const evaluatedTwoArgs = await json('evaluate_script', {
    pageId,
    function: '(a, b) => ({ a: a.tagName, b: b.tagName })',
    args: [snapshotUids[0], snapshotUids[1]],
  });
  console.log('evaluate two args:', JSON.stringify(evaluatedTwoArgs.result));
  assert.ok(evaluatedTwoArgs.result.a && evaluatedTwoArgs.result.b);

  const scriptResult = await json('evaluate_script', {
    pageId,
    format: 'script',
    function: 'return { url: location.href, count: document.querySelectorAll(".dock__item").length };',
  });
  console.log('evaluate script:', JSON.stringify(scriptResult.result));
  assert.equal(typeof scriptResult.result.count, 'number');

  const waitResult = await json('wait_for', { pageId, text: ['主题设置'], timeout: 5000 });
  console.log('wait_for:', JSON.stringify(waitResult));
  assert.equal(waitResult.ok, true);

  const emulated = await json('emulate', { pageId, viewport: '390x844', theme: 'dark', density: 'default' });
  console.log('emulate:', JSON.stringify({ changes: emulated.changes, appearance: emulated.appearance }));
  assert.equal(emulated.appearance.viewport.width, 390);
  assert.equal(emulated.appearance.themeMode, 'dark');

  await json('emulate', { pageId, viewport: '1600x1000', theme: 'light', density: 'default' });
  const reloaded = await json('navigate_page', { pageId, type: 'reload' });
  console.log('reload:', JSON.stringify({ type: reloaded.page.navigationType, theme: reloaded.page.theme, url: reloaded.page.url }));
  assert.equal(reloaded.page.theme, 'light');

  const shotPath = join(tempDir, 'desktop.png');
  const shot = await json('take_screenshot', { pageId, filePath: shotPath });
  console.log('screenshot:', JSON.stringify(shot));
  assert.ok(statSync(shotPath).size > 0);

  const inlineShot = await call('take_screenshot', { pageId, selector: 'body', format: 'jpeg', quality: 60 });
  const imageBlock = inlineShot.content.find((item) => item.type === 'image');
  assert.ok(imageBlock && imageBlock.data.length > 0, 'inline screenshot should return image content');

  const consoleMessages = await json('list_console_messages', { pageId, pageSize: 5 });
  console.log('console:', JSON.stringify(consoleMessages));
  assert.equal(typeof consoleMessages.total, 'number');

  const mobile = await json('new_page', { frontend: 'mobile' });
  const mobileId = mobile.page.pageId;
  console.log('mobile page:', JSON.stringify(mobile.page));
  assert.equal(mobile.page.frontend, 'mobile');
  assert.equal(mobile.page.viewport.width, 390);
  const mobileEnv = await json('evaluate_script', {
    pageId: mobileId,
    function: '() => ({ w: innerWidth, dpr: devicePixelRatio, ua: navigator.userAgent, touch: navigator.maxTouchPoints })',
  });
  console.log('mobile env:', JSON.stringify(mobileEnv.result));
  assert.match(mobileEnv.result.ua, /iPhone/);
  assert.equal(mobileEnv.result.w, 390);

  const stale = await client.callTool({ name: 'click', arguments: { pageId, uid: 'e99999' } });
  assert.equal(stale.isError, true);
  assert.equal(JSON.parse(textOf(stale)).code, 'STALE_UID');

  const closedMobile = await json('close_page', { pageId: mobileId });
  assert.deepEqual(closedMobile, { closed: mobileId, remaining: [pageId] });
  const lastPage = await client.callTool({ name: 'close_page', arguments: { pageId } });
  assert.equal(lastPage.isError, true);
  assert.equal(JSON.parse(textOf(lastPage)).code, 'LAST_PAGE');

  console.log('SMOKE OK');
} finally {
  await client.close().catch(() => undefined);
  rmSync(tempDir, { recursive: true, force: true });
}