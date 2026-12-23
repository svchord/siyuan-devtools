/** 场景：夹具页交互与回归。覆盖输入、伪元素几何、wait_for 超时、快照、网络、样式来源与多页面路由。 */
import assert from 'node:assert/strict';
import { existsSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const scenario = {
  name: 'fixture-interaction',
  description: '夹具页：输入/伪元素/wait_for/快照/样式来源/网络/多页面回归',
  async run(ctx) {
    const { json, call, jsonStructured, expectError, textOf, fixtureUrl, secondUrl, tempDir } = ctx;

    const created = await json('new_page', { target: 'browser', url: fixtureUrl, frontend: 'desktop' });
    const pageId = created.page.pageId;
    const navigated = await json('navigate_page', { pageId, type: 'url', url: fixtureUrl });
    assert.equal(navigated.page.url, fixtureUrl);
    assert.equal((await json('wait_for', { pageId, text: ['交互夹具'], visible: true, timeout: 5000 })).matched, '交互夹具');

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
    const mobile = await json('new_page', { target: 'browser', url: fixtureUrl, frontend: 'mobile' });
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
    const selectedDesktop = await json('select_page', { pageId });
    assert.equal(selectedDesktop.page.selected, true);
    assert.equal((await json('list_pages')).pages.filter((page) => page.selected).length, 1);

    await expectError('click', { pageId, uid: '999_999' }, 'STALE_UID');

    const closedMobile = await json('close_page', { pageId: mobileId });
    assert.deepEqual(closedMobile, { closed: mobileId, remaining: [pageId] });
    await expectError('close_page', { pageId }, 'LAST_PAGE');
  },
};