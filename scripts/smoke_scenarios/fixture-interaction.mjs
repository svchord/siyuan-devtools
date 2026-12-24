/** 场景：夹具页交互与回归。覆盖输入、伪元素几何、wait_for 超时、快照、网络、样式来源与多页面路由。 */
import assert from 'node:assert/strict';
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

    // type_text：不带目标输入到当前焦点（Protyle 式 contenteditable），带目标先聚焦再逐键输入。
    await json('click', { pageId, selector: '#protyle-like' });
    const typed = await json('type_text', { pageId, text: '逐键ABC' });
    assert.equal(typed.ok, true);
    assert.equal(typed.typed, 5);
    const protyleText = await json('evaluate_script', {
      pageId,
      function: '() => ({ text: document.getElementById("protyle-like").textContent, inputs: window.__protyleInputs })',
    });
    assert.ok(protyleText.result.text.includes('逐键ABC'), `type_text should insert text into contenteditable, got ${protyleText.result.text}`);
    assert.ok(protyleText.result.inputs.length > 0, 'type_text should trigger real input events');
    await json('type_text', { pageId, selector: '#text-input', text: 'XYZ' });
    assert.equal(
      (await json('evaluate_script', { pageId, function: '() => document.getElementById("text-input").value' })).result.includes('XYZ'),
      true
    );

    // upload_file：input[type=file] 直传与按钮触发 filechooser 两种模式，以及错误路径。
    const uploadA = join(tempDir, 'upload-a.txt');
    const uploadB = join(tempDir, 'upload-b.txt');
    writeFileSync(uploadA, 'alpha-content');
    writeFileSync(uploadB, 'beta-content');
    const directUpload = await json('upload_file', { pageId, selector: '#file-input', files: [uploadA] });
    assert.equal(directUpload.mode, 'input');
    assert.deepEqual((await json('evaluate_script', { pageId, function: '() => window.__inputFiles' })).result, ['upload-a.txt']);
    const chooserUpload = await json('upload_file', { pageId, selector: '#file-trigger', files: [uploadB] });
    assert.equal(chooserUpload.mode, 'filechooser');
    assert.deepEqual((await json('evaluate_script', { pageId, function: '() => window.__chooserFiles' })).result, ['upload-b.txt']);
    await expectError('upload_file', { pageId, selector: '#file-input', files: [join(tempDir, 'missing-upload.txt')] }, 'FILE_NOT_FOUND');
    await expectError('upload_file', { pageId, selector: '#file-input', files: [join(homedir(), 'syd-outside-upload.txt')] }, 'PATH_NOT_ALLOWED');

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
    // 默认 DOM 快照直接给出思源属性令牌（可从中提取 blockId 做语义定位），且不混入内联 data-type span 噪声。
    const domSnapForAttrs = textOf(await call('take_snapshot', { pageId, maxElements: 200 }));
    const semanticLine = domSnapForAttrs.split('\n').find((line) => line.includes('思源语义块')) ?? '';
    assert.ok(semanticLine.includes('blockId="20241222-smoke-block"') && semanticLine.includes('dataType="NodeParagraph"'), `DOM snapshot should output SiYuan attributes: ${semanticLine}`);
    assert.ok(!domSnapForAttrs.includes('dataType="strong"'), 'inline data-type=strong span should not flood DOM snapshot');
    const snapshotBlockId = /blockId="([^"]+)"/.exec(semanticLine)?.[1];
    assert.equal(snapshotBlockId, '20241222-smoke-block');
    await json('click', { pageId, blockId: snapshotBlockId });
    assert.equal((await json('evaluate_script', { pageId, function: '() => window.__semanticClicks' })).result, 1);

    // Shadow DOM：DOM 快照遍历到 shadow 内元素并给 uid，可用 uid 点击和读规则（句柄桥接无 CSS selector 也可读）。
    const shadowLine = domSnapForAttrs.split('\n').find((line) => line.includes('Shadow 按钮')) ?? '';
    assert.ok(shadowLine.includes('blockId="shadow-btn-1"'), `shadow element should appear in DOM snapshot: ${shadowLine}`);
    const shadowUid = /\[uid=(\d+_\d+)\]/.exec(shadowLine)?.[1];
    await json('click', { pageId, uid: shadowUid });
    assert.equal((await json('evaluate_script', { pageId, function: '() => window.__shadowClicks' })).result, 1);
    const shadowRules = await json('get_css_styles', { pageId, uid: shadowUid, includeMatchedRules: true, pageSize: 50 });
    assert.ok(shadowRules.matchedRules.some((rule) => rule.selector.includes('button')), 'shadow DOM uid styles should resolve via handle bridge');
    const axSnap = await call('take_snapshot', { pageId, mode: 'accessibility', maxElements: 200 });
    assert.equal(axSnap.structuredContent.mode, 'accessibility');
    const axText = textOf(axSnap);
    const axButtonLine = axText.split('\n').find((line) => line.includes('按键目标') && line.includes('[uid=')) ?? '';
    const axUid = /\[uid=(\d+_\d+)\]/.exec(axButtonLine)?.[1];
    assert.ok(axUid, 'AX snapshot built via backendNodeId should include button uid');
    await json('click', { pageId, uid: axUid });
    // 再做一次 AX 子树快照，确认 selector 子树过滤与句柄解析无交叉污染。
    const axSub = await call('take_snapshot', { pageId, mode: 'accessibility', selector: '#modal-panel', maxElements: 50 });
    assert.ok(textOf(axSub).includes('弹窗按钮'), `AX subtree snapshot should contain modal button: ${textOf(axSub)}`);
    assert.ok(axSub.structuredContent.count > 0, 'AX subtree snapshot should resolve elements');
    // CDP 桥接临时 global 必须在返回前全部清理，页面 window 不留句柄表。
    assert.deepEqual(
      (await json('evaluate_script', { pageId, function: '() => Object.keys(globalThis).filter((k) => k.startsWith("__syd_"))' })).result,
      []
    );
    // 语法检查只在页面侧执行，浏览器 SyntaxError 映射为 INVALID_SCRIPT。
    await expectError('evaluate_script', { pageId, format: 'script', function: 'const broken = (' }, 'INVALID_SCRIPT');
    // 另一次同页快照不应影响另一个页面的 uid；跨页面快照隔离在 mobile 页面创建后一并验证。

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
    assert.equal((await json('wait_for', { pageId, text: ['隐藏文本'], visible: false, timeout: 2000 })).ok, true, 'visible:false should match hidden text');
    assert.equal((await json('wait_for', { pageId, text: ['跨节点文本匹配'], visible: true, timeout: 2000 })).ok, true, 'cross-span text should match');
    await expectError('wait_for', { pageId, text: ['casesensitivetext'], visible: true, timeout: 250 }, 'WAIT_TIMEOUT');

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
    assert.equal(fixtureSnapshot.structuredContent.mode, 'dom');
    assert.equal('snapshot' in fixtureSnapshot.structuredContent, false, 'snapshot text should not be duplicated into structuredContent');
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
        (rule) => rule.selector.includes('#switch-host::after') && rule.declarations.some((decl) => decl.property === 'width' && !('active' in decl))
      ),
      'get_css_styles includeMatchedRules should locate pseudo rule declarations without fake active tags'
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
        (decl) => decl.property === 'color' && decl.value === 'rgb(1, 2, 3)' && !('resolved' in decl) && !('active' in decl)
      ),
      'non-var color declaration should expose clean value without fake resolved/active'
    );
    assert.equal(externalStyles.computed.color, 'rgb(1, 2, 3)');

    // var() resolved 语义与规则优先级排序：失败声明的 resolved 是它自己的 var 值，而不是获胜颜色。
    const varStyles = await json('get_css_styles', {
      pageId,
      selector: '#css-var-target',
      includeMatchedRules: true,
      pageSize: 50,
    });
    assert.equal(varStyles.computed.color, 'rgb(10, 20, 30)');
    assert.equal(varStyles.matchedRules[0].selector, '#css-var-target', 'highest-specificity candidate rule should come first');
    const losingRule = varStyles.matchedRules.find((rule) => rule.selector === '.losing-var');
    assert.ok(losingRule, 'losing var rule should be present');
    const losingColorDecl = losingRule.declarations.find((decl) => decl.property === 'color');
    assert.equal(losingColorDecl.value, 'var(--fixture-losing)');
    assert.match(losingColorDecl.resolved, /rgb\(200, 0, 0\)/);
    assert.notEqual(losingColorDecl.resolved, varStyles.computed.color);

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
    // 在 mobile 页做快照不应使桌面页刚拿到的 uid 失效（严格代次只作用于同一页面）。
    const freshDesktopSnap = textOf(await call('take_snapshot', { pageId, maxElements: 50 }));
    const freshDomUid = /\[uid=(\d+_\d+)\]/.exec(freshDesktopSnap)?.[1];
    assert.ok(freshDomUid);
    await call('take_snapshot', { pageId: mobileId, maxElements: 20 });
    assert.equal((await json('get_css_styles', { pageId, uid: freshDomUid })).box !== null, true);

    // 额外页面遗留 pending 弹窗时 close_page 能自动 dismiss 并正常关闭，不残留模态框卡死。
    const extraPage = await json('new_page', { target: 'browser', url: fixtureUrl, frontend: 'desktop' });
    const extraId = extraPage.page.pageId;
    await json('click', { pageId: extraId, selector: '#delayed-dialog' });
    await new Promise((resolveWait) => setTimeout(resolveWait, 700));
    assert.equal((await json('list_dialogs', { pageId: extraId })).dialogs.some((item) => item.outcome === 'pending'), true);
    await json('select_page', { pageId });
    const closedExtra = await json('close_page', { pageId: extraId });
    assert.equal(closedExtra.closed, extraId);
    assert.equal((await json('list_pages')).pages.filter((page) => page.selected).length, 1);

    await expectError('click', { pageId, uid: '999_999' }, 'STALE_UID');

    const closedMobile = await json('close_page', { pageId: mobileId });
    assert.deepEqual(closedMobile, { closed: mobileId, remaining: [pageId] });
    await expectError('close_page', { pageId }, 'LAST_PAGE');
  },
};