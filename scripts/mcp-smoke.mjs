/**
 * 本地端到端冒烟：通过真实 stdio 启动 dist/bin/siyuan-devtools-mcp.js，先对运行中的思源执行真实页面检查，
 * 再导航到本地夹具页，遍历全部 23 个工具并覆盖 wait_for 超时、伪元素几何、零高弹窗快照、原生 dialog、语义定位、Accessibility 快照与性能指标等回归场景。
 *
 * 加 --fixture-only（或 SIYUAN_DEVTOOLS_SMOKE_FIXTURE_ONLY=1）时直接打开本地夹具页，不依赖思源客户端/内核，
 * 可供远程 CI 运行真实 Chrome 的全工具回归。
 *
 * 运行：node scripts/mcp-smoke.mjs [--fixture-only]
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(import.meta.dirname, '..');
const fixtureOnly = process.argv.includes('--fixture-only') || process.env.SIYUAN_DEVTOOLS_SMOKE_FIXTURE_ONLY === '1';
const tempDir = mkdtempSync(join(tmpdir(), 'syd-mcp-smoke-'));
const transport = new StdioClientTransport({
  command: process.execPath,
  // fixture-only 面向无显示环境的自动化回归，显式让 MCP 以无头模式启动 Chrome；
  // 默认是有头模式，在远程 Linux CI 上会因缺少 DISPLAY 直接启动失败。
  args: [join(root, 'dist', 'bin', 'siyuan-devtools-mcp.js'), ...(fixtureOnly ? ['--headless'] : [])],
  cwd: root,
  env: { ...process.env, SIYUAN_PORT: process.env.SIYUAN_PORT ?? '6806' },
});
const client = new Client({ name: 'siyuan-devtools-smoke', version: '1.0.0' });
const calledTools = new Set();

function fixtureHtml(second = false) {
  if (second) {
    return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Second</title></head><body><h1>第二页</h1><a id="back-link" href="/fixture.html">返回夹具</a></body></html>';
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fixture</title>
<link rel="stylesheet" href="/fixture.css">
<style>
  body { margin: 0; font-family: sans-serif; }
  #switch-host { position: relative; width: 40px; height: 24px; margin: 20px; background: #ddd; }
  #switch-host::after { content: ''; position: absolute; width: 18px; height: 18px; left: 26px; top: 10px; transform: translate(-9px, -9px); background: #00f; }
  #nogen { position: relative; width: 40px; height: 24px; margin: 20px; background: #eee; }
  #nogen::before { content: none; position: absolute; width: 10px; height: 10px; left: 20px; top: 5px; }
  #modal-wrap { width: 1208px; height: 0; }
  #modal-panel { position: fixed; left: 100px; top: 100px; width: 300px; height: 200px; background: #fff; border: 1px solid #ccc; }
  #hover-target, #drag-from, #drag-to, #open-dialog, #key-button, #native-confirm, #native-prompt, #delayed-dialog, #semantic-block { display: inline-block; padding: 4px 8px; border: 1px solid #999; }
</style>
</head>
<body>
<h1>交互夹具</h1>
<div id="switch-host"></div>
<div id="nogen"></div>
<button id="key-button">按键目标</button>
<button id="open-dialog">打开弹窗</button>
<button id="native-confirm">原生确认</button>
<button id="native-prompt">原生输入</button>
<button id="delayed-dialog">延迟弹窗</button>
<div id="semantic-block" data-node-id="20241222-smoke-block" data-type="NodeParagraph">思源语义块</div>
<div id="hover-target">Hover target</div><span id="hovered">no</span>
<input id="text-input" aria-label="测试输入" />
<select id="select-input" aria-label="测试下拉"><option value="a">Alpha</option><option value="b">Beta</option></select>
<div id="drag-from" draggable="true">drag from</div><div id="drag-to">drag to</div><span id="drop-result">not-dropped</span>
<span id="hidden-text" style="display:none">隐藏文本</span>
<a id="next-link" href="/second.html">下一页</a>
<script>
  console.log('fixture-console');
  console.error(new Error('fixture-console-error'));
  fetch('/api/ping').then((response) => response.json()).then((data) => { window.__ping = data.pong; }).catch(() => {});
  window.__keyCount = 0;
  window.__nativeConfirmResults = [];
  window.__nativePromptValues = [];
  window.__semanticClicks = 0;
  window.addEventListener('keydown', (event) => {
    if (event.key === 'k') window.__keyCount += 1;
  });
  document.getElementById('native-confirm').addEventListener('click', () => {
    window.__nativeConfirmResults.push(window.confirm('原生确认'));
  });
  document.getElementById('native-prompt').addEventListener('click', () => {
    window.__nativePromptValues.push(window.prompt('原生输入', '默认值'));
  });
  document.getElementById('delayed-dialog').addEventListener('click', () => {
    setTimeout(() => { window.confirm('延迟确认'); }, 500);
  });
  document.getElementById('semantic-block').addEventListener('click', () => {
    window.__semanticClicks += 1;
  });
  document.getElementById('hover-target').addEventListener('mouseenter', () => {
    document.getElementById('hovered').textContent = 'yes';
  });
  document.getElementById('open-dialog').addEventListener('click', () => {
    if (document.getElementById('modal-wrap')) return;
    const wrap = document.createElement('div');
    wrap.id = 'modal-wrap';
    wrap.className = 'b3-dialog--open';
    const panel = document.createElement('div');
    panel.id = 'modal-panel';
    panel.className = 'config__panel';
    const button = document.createElement('button');
    button.textContent = '弹窗按钮';
    const text = document.createElement('p');
    text.textContent = '设置页文字';
    panel.appendChild(button);
    panel.appendChild(text);
    wrap.appendChild(panel);
    document.body.appendChild(wrap);
  });
  document.getElementById('drag-from').addEventListener('dragstart', (event) => {
    event.dataTransfer.setData('text/plain', 'drag');
    event.dataTransfer.effectAllowed = 'move';
  });
  document.getElementById('drag-to').addEventListener('dragover', (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  });
  document.getElementById('drag-to').addEventListener('drop', (event) => {
    event.preventDefault();
    document.getElementById('drop-result').textContent = 'dropped';
  });
</script>
</body>
</html>`;
}

function textOf(result) {
  return (result.content ?? [])
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
}

async function rawCall(name, args = {}) {
  return client.callTool({ name, arguments: args });
}

async function call(name, args = {}) {
  const result = await rawCall(name, args);
  if (result.isError) {
    throw new Error(`${name} failed: ${textOf(result)}`);
  }
  calledTools.add(name);
  return result;
}

async function json(name, args = {}) {
  return JSON.parse(textOf(await call(name, args)));
}

async function jsonStructured(name, args = {}) {
  const result = await call(name, args);
  const parsed = JSON.parse(textOf(result));
  assert.deepEqual(result.structuredContent, parsed, `${name} structuredContent should mirror JSON text`);
  return parsed;
}

async function expectError(name, args, expectedCode) {
  const result = await rawCall(name, args);
  assert.equal(result.isError, true, `${name} should fail with ${expectedCode}`);
  const payload = JSON.parse(textOf(result));
  assert.equal(payload.code, expectedCode);
  return payload;
}

const server = createServer((request, response) => {
  const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  if (path === '/fixture.html') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(fixtureHtml(false));
    return;
  }
  if (path === '/second.html') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(fixtureHtml(true));
    return;
  }
  if (path === '/fixture.css') {
    response.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
    response.end('/* fixture stylesheet */\n#hover-target { color: rgb(1, 2, 3); }\n');
    return;
  }
  if (path === '/api/ping') {
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    response.end('{"pong":true}');
    return;
  }
  if (path === '/api/large') {
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ data: 'x'.repeat(12_000) }));
    return;
  }
  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  response.end('not found');
});
await new Promise((resolveListen, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolveListen);
});
const serverAddress = server.address();
const fixturePort = typeof serverAddress === 'object' && serverAddress ? serverAddress.port : 0;
const fixtureUrl = `http://127.0.0.1:${fixturePort}/fixture.html`;
const secondUrl = `http://127.0.0.1:${fixturePort}/second.html`;

try {
  await client.connect(transport);
  const listed = await client.listTools();
  const toolNames = listed.tools.map((tool) => tool.name);
  console.log('tools:', listed.tools.length);
  assert.equal(listed.tools.length, 23);

  assert.deepEqual(await jsonStructured('list_pages'), { pages: [] });

  let pageId = 0;
  if (!fixtureOnly) {
  const created = await json('new_page', { frontend: 'desktop' });
  pageId = created.page.pageId;
  console.log('new_page:', JSON.stringify(created.page));
  assert.equal(created.page.frontend, 'desktop');

  const snapshot = await call('take_snapshot', { pageId, maxElements: 60 });
  const snapshotText = textOf(snapshot);
  console.log('snapshot lines:', snapshotText.split('\n').length);
  console.log(snapshotText.split('\n').slice(0, 8).join('\n'));
  assert.match(snapshotText, /\[uid=\d+_\d+\]/);
  const uid = /\[uid=(\d+_\d+)\]/.exec(snapshotText)?.[1];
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
  assert.ok(Math.abs(evaluated.result.dpr - 1) < 0.01, `unexpected dpr: ${evaluated.result.dpr}`);

  const evaluatedArgs = await json('evaluate_script', {
    pageId,
    function: '(el) => ({ tag: el.tagName, text: (el.textContent || "").slice(0, 30) })',
    args: [uid],
  });
  console.log('evaluate args:', JSON.stringify(evaluatedArgs.result));
  assert.ok(evaluatedArgs.result.tag);

  const snapshotUids = [...snapshotText.matchAll(/\[uid=(\d+_\d+)\]/g)].map((match) => match[1]);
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

  const waitResult = await json('wait_for', { pageId, text: ['工作空间'], timeout: 5000 });
  console.log('wait_for:', JSON.stringify(waitResult));
  assert.equal(waitResult.ok, true);
  assert.equal(waitResult.matched, '工作空间');

  const emulated = await json('emulate', {
    pageId,
    viewport: '390x844',
    theme: 'dark',
    density: 'default',
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  });
  console.log('emulate:', JSON.stringify({ changes: emulated.changes, appearance: emulated.appearance }));
  assert.equal(emulated.appearance.viewport.width, 390);
  assert.equal(emulated.appearance.themeMode, 'dark');
  const media = await json('evaluate_script', {
    pageId,
    function: '() => ({ dark: matchMedia("(prefers-color-scheme: dark)").matches, reduce: matchMedia("(prefers-reduced-motion: reduce)").matches })',
  });
  assert.equal(media.result.dark, true);
  assert.equal(media.result.reduce, true);
  await json('emulate', {
    pageId,
    viewport: '1600x1000',
    theme: 'light',
    density: 'default',
    colorScheme: 'light',
    reducedMotion: 'no-preference',
  });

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
  } else {
    const created = await json('new_page', { target: 'browser', url: fixtureUrl, frontend: 'desktop' });
    pageId = created.page.pageId;
    console.log('fixture new_page:', JSON.stringify(created.page));
    assert.equal(created.page.target, 'browser');
    assert.equal(created.page.url, fixtureUrl);
    // pageId 可省略：缺省使用 select_page 选中的当前页（new_page 已把新页设为选中页）。
    assert.match(textOf(await call('take_snapshot', { maxElements: 10 })), /\[uid=\d+_\d+\]/);
  }

  // —— 本地夹具页：遍历交互、伪元素、弹窗快照、wait_for 超时等回归场景 ——
  const navigated = await json('navigate_page', { pageId, type: 'url', url: fixtureUrl });
  assert.equal(navigated.page.url, fixtureUrl);
  const fixtureWait = await json('wait_for', { pageId, text: ['交互夹具'], visible: true, timeout: 5000 });
  assert.equal(fixtureWait.matched, '交互夹具');

  // 思源语义定位：blockId + dataType 解析 data-* 属性，且可驱动点击。
  const semanticStyles = await json('get_css_styles', {
    pageId,
    blockId: '20241222-smoke-block',
    dataType: 'NodeParagraph',
  });
  assert.equal(semanticStyles.visible, true);
  assert.ok(semanticStyles.box && semanticStyles.box.width > 0, 'semantic target should measure block');
  assert.equal(semanticStyles.target.blockId, '20241222-smoke-block');
  const semanticClick = await json('click', { pageId, blockId: '20241222-smoke-block', dataType: 'NodeParagraph' });
  assert.equal(semanticClick.ok, true);
  assert.equal(
    (await json('evaluate_script', { pageId, function: '() => window.__semanticClicks' })).result,
    1,
    'semantic target click should hit the block'
  );

  // 可选 Accessibility 快照：原生角色/名称 + 可用的 uid 定位。
  const a11ySnapshot = await call('take_snapshot', { pageId, mode: 'accessibility', maxElements: 120 });
  assert.equal(a11ySnapshot.structuredContent.mode, 'accessibility');
  const a11yText = textOf(a11ySnapshot);
  const a11yKeyLine = a11yText.split('\n').find((line) => line.includes('按键目标') && line.includes('[uid='));
  assert.ok(a11yKeyLine, 'accessibility snapshot should include named button');
  assert.match(a11yKeyLine, /button "按键目标" \[uid=\d+_\d+\]/);
  const a11yUid = /\[uid=(\d+_\d+)\]/.exec(a11yKeyLine)?.[1];
  assert.ok(a11yUid, 'accessibility snapshot button should have uid');
  const a11yStyles = await json('get_css_styles', { pageId, uid: a11yUid });
  assert.ok(a11yStyles.box && a11yStyles.box.width > 0, 'accessibility uid should resolve element handle');

  // 性能指标：Navigation/资源摘要 + CDP 累计指标。
  const performanceMetrics = await json('get_performance_metrics', { pageId });
  assert.equal(performanceMetrics.ok, true);
  assert.equal(performanceMetrics.url, fixtureUrl);
  assert.equal(performanceMetrics.navigation.type, 'navigate');
  assert.ok(performanceMetrics.resources.count >= 1, 'fixture stylesheet should appear in resources');
  assert.ok(performanceMetrics.resources.slowest.length >= 1);
  assert.ok(performanceMetrics.browserMetrics && typeof performanceMetrics.browserMetrics.taskDurationMs === 'number');
  assert.ok(performanceMetrics.memory && performanceMetrics.memory.usedJSHeapSize > 0);

  // 原生 dialog：默认 dismiss、显式 accept、promptText 与动作之外延迟弹窗记录。
  const confirmDismiss = await json('click', { pageId, selector: '#native-confirm' });
  assert.equal(confirmDismiss.dialogs?.length, 1);
  assert.equal(confirmDismiss.dialogs[0].type, 'confirm');
  assert.equal(confirmDismiss.dialogs[0].message, '原生确认');
  assert.equal(confirmDismiss.dialogs[0].defaultPrompt, null);
  assert.equal(confirmDismiss.dialogs[0].action, 'dismissed');
  assert.equal(confirmDismiss.dialogs[0].outcome, 'dismissed');
  assert.equal(typeof confirmDismiss.dialogs[0].id, 'number');
  assert.equal(
    (await json('evaluate_script', { pageId, function: '() => window.__nativeConfirmResults.at(-1)' })).result,
    false
  );
  const confirmAccept = await json('click', { pageId, selector: '#native-confirm', dialogPolicy: 'accept' });
  assert.equal(confirmAccept.dialogs[0].action, 'accepted');
  assert.equal(confirmAccept.dialogs[0].outcome, 'accepted');
  assert.equal(
    (await json('evaluate_script', { pageId, function: '() => window.__nativeConfirmResults.at(-1)' })).result,
    true
  );
  const promptAccept = await json('click', {
    pageId,
    selector: '#native-prompt',
    dialogPolicy: 'accept',
    promptText: '思源输入',
  });
  assert.equal(promptAccept.dialogs[0].type, 'prompt');
  assert.equal(promptAccept.dialogs[0].message, '原生输入');
  assert.equal(promptAccept.dialogs[0].defaultPrompt, '默认值');
  assert.equal(promptAccept.dialogs[0].action, 'accepted');
  assert.equal(promptAccept.dialogs[0].outcome, 'accepted');
  assert.equal(
    (await json('evaluate_script', { pageId, function: '() => window.__nativePromptValues.at(-1)' })).result,
    '思源输入'
  );
  await json('click', { pageId, selector: '#delayed-dialog' });
  await new Promise((resolveWait) => setTimeout(resolveWait, 900));
  const dialogList = await json('list_dialogs', { pageId, pageSize: 50 });
  assert.ok(dialogList.total >= 4);
  assert.equal(dialogList.dialogs[0].id, 1);
  const delayedRecord = dialogList.dialogs.find((item) => item.message === '延迟确认');
  assert.ok(delayedRecord, 'list_dialogs should include delayed dialog outside action');
  assert.equal(delayedRecord.action, 'dismissed');
  assert.equal(delayedRecord.outcome, 'dismissed');

  if (fixtureOnly) {
    const fixtureEmulate = await json('emulate', {
      pageId,
      viewport: '390x844',
      theme: 'dark',
      density: 'default',
      colorScheme: 'dark',
      reducedMotion: 'reduce',
    });
    assert.equal(fixtureEmulate.appearance.viewport.width, 390);
    assert.equal(fixtureEmulate.appearance.themeMode, 'dark');
    const fixtureMedia = await json('evaluate_script', {
      pageId,
      function: '() => ({ dark: matchMedia("(prefers-color-scheme: dark)").matches, reduce: matchMedia("(prefers-reduced-motion: reduce)").matches })',
    });
    assert.equal(fixtureMedia.result.dark, true);
    assert.equal(fixtureMedia.result.reduce, true);
    // 整组替换：只传 theme → 没传的 viewport 清除并回退到首次 override 前（1600x1000），media 回退默认。
    const replaceProbe = await json('emulate', { pageId, theme: 'dark' });
    assert.equal(replaceProbe.appearance.viewport.width, 1600, 'omitted viewport should revert to baseline');
    assert.equal(replaceProbe.overrides.viewport, null);
    const mediaAfterClear = await json('evaluate_script', {
      pageId,
      function: '() => ({ dark: matchMedia("(prefers-color-scheme: dark)").matches })',
    });
    assert.equal(mediaAfterClear.result.dark, false);
    await json('emulate', {
      pageId,
      viewport: '1600x1000',
      theme: 'light',
      density: 'default',
      colorScheme: 'light',
      reducedMotion: 'no-preference',
    });
  }

  const hovered = await json('hover', { pageId, selector: '#hover-target' });
  assert.equal(hovered.ok, true);
  const hoveredText = await json('evaluate_script', {
    pageId,
    function: '() => document.getElementById("hovered").textContent',
  });
  assert.equal(hoveredText.result, 'yes');

  const filled = await json('fill', { pageId, selector: '#text-input', value: '你好 思源' });
  assert.equal(filled.ok, true);
  const inputValue = await json('evaluate_script', {
    pageId,
    function: '() => document.getElementById("text-input").value',
  });
  assert.equal(inputValue.result, '你好 思源');
  await json('fill', { pageId, selector: '#select-input', value: 'Beta' });
  const selectValue = await json('evaluate_script', {
    pageId,
    function: '() => document.getElementById("select-input").value',
  });
  assert.equal(selectValue.result, 'b');

  await json('click', { pageId, selector: '#key-button' });
  const pressed = await json('press_key', { pageId, key: 'k' });
  assert.equal(pressed.ok, true);
  const keyCount = await json('evaluate_script', { pageId, function: '() => window.__keyCount' });
  assert.equal(keyCount.result, 1);

  // 点击打开零高包装层里的 fixed 弹窗；includeSnapshot 应直接返回弹窗内容。
  const clicked = await jsonStructured('click', { pageId, selector: '#open-dialog', includeSnapshot: true });
  assert.equal(clicked.ok, true);
  assert.match(clicked.snapshot, /弹窗按钮/, 'includeSnapshot should contain the fixed dialog');
  const fullSnapshot = await call('take_snapshot', { pageId, maxElements: 120 });
  assert.match(textOf(fullSnapshot), /弹窗按钮/, 'default take_snapshot should contain the fixed dialog');
  const fullSnapshotText = textOf(fullSnapshot);
  const uidForLabel = (label) => {
    const line = fullSnapshotText.split('\n').find((item) => item.includes(label));
    return line ? /\[uid=(\d+_\d+)\]/.exec(line)?.[1] : undefined;
  };
  const keyButtonUid = uidForLabel('按键目标');
  assert.ok(keyButtonUid, 'snapshot should include the key button uid');
  const keyCountBefore = (await json('evaluate_script', { pageId, function: '() => window.__keyCount' })).result;
  await json('click', { pageId, uid: keyButtonUid });
  await json('press_key', { pageId, key: 'k' });
  assert.equal(
    (await json('evaluate_script', { pageId, function: '() => window.__keyCount' })).result,
    keyCountBefore + 1,
    'click by snapshot uid should hit the element'
  );
  const uidStyles = await json('get_css_styles', { pageId, uid: keyButtonUid });
  assert.ok(uidStyles.box && uidStyles.box.width > 0, 'get_css_styles by uid should measure the element');
  const modalSnapshot = await call('take_snapshot', { pageId, selector: '#modal-panel', verbose: true });
  assert.match(textOf(modalSnapshot), /弹窗按钮/);
  assert.match(textOf(modalSnapshot), /设置页文字/);

  // 旧快照的 uid 在新快照之后必须报 STALE_UID，不能静默命中新快照里同序号的元素。
  const staleModalUid = /\[uid=(\d+_\d+)\]/.exec(textOf(modalSnapshot))?.[1];
  assert.ok(staleModalUid, 'modal snapshot should include a uid');
  await call('take_snapshot', { pageId, maxElements: 20 });
  await expectError('click', { pageId, uid: staleModalUid }, 'STALE_UID');

  // evaluate_script 的函数表达式只能在页面里求值：Node 专有的 process 在页面里不存在。
  const nodeEvalProbe = join(tempDir, 'node-eval-probe.txt');
  await expectError(
    'evaluate_script',
    {
      pageId,
      function: `(() => { process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(nodeEvalProbe)}, 'x'); return () => 1; })()`,
    },
    'SCRIPT_ERROR'
  );
  assert.equal(existsSync(nodeEvalProbe), false, 'evaluate_script must not execute in the Node process');

  const pseudoSwitch = await json('get_css_styles', {
    pageId,
    selector: '#switch-host',
    pseudo: 'after',
    computedProperties: ['width', 'height', 'left', 'top', 'transform', 'content'],
  });
  console.log('pseudo switch:', JSON.stringify({ box: pseudoSwitch.box, visible: pseudoSwitch.visible, computed: pseudoSwitch.computed }));
  assert.equal(pseudoSwitch.visible, true);
  assert.equal(pseudoSwitch.box.width, 18);
  assert.equal(pseudoSwitch.box.height, 18);
  const pseudoHost = await json('get_css_styles', { pageId, selector: '#switch-host' });
  assert.equal(pseudoHost.box.width, 40);
  assert.equal(pseudoHost.box.height, 24);
  assert.ok(Math.abs(pseudoSwitch.box.x - (pseudoHost.box.x + 26 - 9)) < 0.02);
  assert.ok(Math.abs(pseudoSwitch.box.y - (pseudoHost.box.y + 10 - 9)) < 0.02);
  const pseudoNone = await json('get_css_styles', { pageId, selector: '#nogen', pseudo: 'before' });
  assert.equal(pseudoNone.box, null);
  assert.equal(pseudoNone.visible, false);

  const missingStarted = Date.now();
  await expectError('wait_for', { pageId, text: ['__definitely_missing_12345__'], visible: true, timeout: 400 }, 'WAIT_TIMEOUT');
  assert.ok(Date.now() - missingStarted >= 300, 'wait_for should actually wait for the timeout');
  await expectError('wait_for', { pageId, text: ['隐藏文本'], visible: true, timeout: 300 }, 'WAIT_TIMEOUT');

  const dragged = await json('drag', {
    pageId,
    from: { selector: '#drag-from' },
    to: { selector: '#drag-to' },
  });
  assert.equal(dragged.ok, true);
  const dropResult = await json('evaluate_script', {
    pageId,
    function: '() => document.getElementById("drop-result").textContent',
  });
  assert.equal(dropResult.result, 'dropped');

  const resized = await json('resize_page', { pageId, width: 1024, height: 768 });
  console.log('resize:', JSON.stringify(resized));
  assert.equal(resized.viewport.width, 1024);
  assert.equal(resized.viewport.height, 768);

  const fixtureShotPath = join(tempDir, 'fixture.png');
  const fixtureShot = await jsonStructured('take_screenshot', { pageId, filePath: fixtureShotPath });
  assert.equal(fixtureShot.ok, true);
  assert.equal(fixtureShot.pageId, pageId);
  assert.ok(statSync(fixtureShotPath).size > 0);
  // filePath 只能写入 cwd / 系统临时目录 / --filesystem-root。
  await expectError('take_screenshot', { pageId, filePath: join(homedir(), 'syd-path-policy-probe.png') }, 'PATH_NOT_ALLOWED');
  const fixtureInlineShot = await call('take_screenshot', { pageId, selector: 'body', format: 'jpeg', quality: 60 });
  assert.ok(
    fixtureInlineShot.content.some((item) => item.type === 'image' && item.data.length > 0),
    'fixture inline screenshot should return image content'
  );
  assert.equal(fixtureInlineShot.structuredContent.ok, true);
  assert.equal(fixtureInlineShot.structuredContent.pageId, pageId);
  const fixtureSnapshot = await call('take_snapshot', { pageId, selector: '#modal-panel', maxElements: 20 });
  assert.equal(typeof fixtureSnapshot.structuredContent.snapshot, 'string');
  assert.equal(typeof fixtureSnapshot.structuredContent.count, 'number');

  const fixtureConsole = await json('list_console_messages', { pageId, types: ['log'], pageSize: 20 });
  const logMessage = fixtureConsole.messages.find((message) => message.text.includes('fixture-console'));
  assert.ok(logMessage, 'list_console_messages should include fixture console log');
  assert.equal(typeof logMessage.id, 'number');
  const logDetail = await json('get_console_message', { pageId, id: logMessage.id });
  assert.equal(logDetail.message.text, 'fixture-console');
  assert.equal(typeof logDetail.message.timestamp, 'number');
  const fixtureErrors = await json('list_console_messages', { pageId, types: ['error'], pageSize: 20 });
  const errorMessage = fixtureErrors.messages.find((message) => message.text.includes('fixture-console-error'));
  assert.ok(errorMessage, 'list_console_messages should include fixture console error');
  const errorDetail = await json('get_console_message', { pageId, id: errorMessage.id });
  assert.match(errorDetail.message.stack ?? '', /fixture-console-error/);

  // 匹配规则与来源：夹具内联样式里的 #switch-host::after 规则应可定位并标记 active/resolved。
  const matchedRules = await json('get_css_styles', {
    pageId,
    selector: '#switch-host',
    pseudo: 'after',
    computedProperties: ['width', 'height'],
    includeMatchedRules: true,
    pageSize: 20,
  });
  assert.ok(
    matchedRules.matchedRules.some(
      (rule) => rule.selector.includes('#switch-host::after') && rule.declarations.some((decl) => decl.property === 'width' && decl.active === true)
    ),
    'get_css_styles includeMatchedRules should locate active pseudo rule'
  );
  const inheritedRules = await json('get_css_styles', {
    pageId,
    selector: '#switch-host',
    includeMatchedRules: true,
    includeInherited: true,
    pageSize: 50,
  });
  assert.ok(Array.isArray(inheritedRules.inheritedRules), 'includeInherited should return inheritedRules');
  const externalStyles = await json('get_css_styles', {
    pageId,
    selector: '#hover-target',
    includeMatchedRules: true,
    pageSize: 20,
  });
  const externalRule = externalStyles.matchedRules.find((rule) => rule.selector === '#hover-target');
  assert.ok(externalRule, 'matchedRules should include external stylesheet rule');
  assert.equal(externalRule.source, 'fixture.css');
  assert.equal(externalRule.line, 2);
  assert.ok(externalRule.url.endsWith('/fixture.css'));
  assert.ok(
    externalRule.declarations.some(
      (decl) => decl.property === 'color' && decl.active === true && decl.resolved === 'rgb(1, 2, 3)'
    ),
    'external rule color should be active and resolved'
  );

  // 网络列表与详情：小响应体内联，大响应体摘要 + 文件引用。
  const pingResult = await json('evaluate_script', {
    pageId,
    format: 'script',
    function: "const response = await fetch('/api/ping?smoke=1'); return await response.json();",
  });
  assert.equal(pingResult.result.pong, true);
  const pingList = await json('list_network_requests', { pageId, urlContains: '/api/ping?smoke=1' });
  assert.equal(pingList.total, 1);
  const pingSummary = pingList.requests[0];
  assert.equal(pingSummary.status, 200);
  const pingDetail = await json('get_network_request', { pageId, id: pingSummary.id });
  assert.equal(pingDetail.request.status, 200);
  assert.equal(pingDetail.request.ok, true);
  assert.match(pingDetail.request.body.text, /"pong":true/);

  const largeResult = await json('evaluate_script', {
    pageId,
    format: 'script',
    function: "const response = await fetch('/api/large?smoke=1'); return (await response.text()).length;",
  });
  assert.ok(largeResult.result > 12000);
  const largeList = await json('list_network_requests', { pageId, urlContains: '/api/large?smoke=1' });
  assert.equal(largeList.total, 1);
  const largeDetail = await json('get_network_request', { pageId, id: largeList.requests[0].id });
  assert.equal(largeDetail.request.body.truncated, true);
  assert.ok(largeDetail.request.body.preview.startsWith('{"data":"xxxx'));
  assert.ok(statSync(largeDetail.request.body.filePath).size > 12000);
  rmSync(largeDetail.request.body.filePath, { force: true });

  // url + back + forward 导航
  const second = await json('navigate_page', { pageId, type: 'url', url: secondUrl });
  assert.equal(second.page.url, secondUrl);
  const back = await json('navigate_page', { pageId, type: 'back' });
  assert.equal(back.page.url, fixtureUrl);
  const forward = await json('navigate_page', { pageId, type: 'forward' });
  assert.equal(forward.page.url, secondUrl);
  await json('navigate_page', { pageId, type: 'back' });
  assert.equal((await json('wait_for', { pageId, text: ['交互夹具'], timeout: 3000 })).matched, '交互夹具');

  // 第二页面：mobile + select_page
  const mobile = await json(
    'new_page',
    fixtureOnly ? { target: 'browser', url: fixtureUrl, frontend: 'mobile' } : { frontend: 'mobile' }
  );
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
  assert.ok(Math.abs(mobileEnv.result.dpr - 3) < 0.01);
  const listedPages = await json('list_pages');
  assert.equal(listedPages.pages.length, 2);
  const selectedMobile = await json('select_page', { pageId: mobileId });
  assert.equal(selectedMobile.page.selected, true);
  const selectedDesktop = await json('select_page', { pageId: pageId });
  assert.equal(selectedDesktop.page.selected, true);
  assert.equal((await json('list_pages')).pages.filter((page) => page.selected).length, 1);

  await expectError('click', { pageId, uid: '999_999' }, 'STALE_UID');

  const closedMobile = await json('close_page', { pageId: mobileId });
  assert.deepEqual(closedMobile, { closed: mobileId, remaining: [pageId] });
  await expectError('close_page', { pageId }, 'LAST_PAGE');

  const missingTools = toolNames.filter((name) => !calledTools.has(name));
  assert.deepEqual(missingTools, [], `smoke did not call all tools: ${missingTools.join(', ')}`);
  console.log(`tool coverage: ${calledTools.size}/${toolNames.length}`);
  console.log('SMOKE OK');
} finally {
  await client.close().catch(() => undefined);
  await new Promise((resolveClose) => server.close(resolveClose));
  rmSync(tempDir, { recursive: true, force: true });
}
