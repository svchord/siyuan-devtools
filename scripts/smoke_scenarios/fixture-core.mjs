/** 场景：夹具页核心能力。语义定位、Accessibility 快照、性能指标、原生 dialog 与 emulate。 */
import assert from 'node:assert/strict';

export const scenario = {
  name: 'fixture-core',
  description: '夹具页：语义定位、A11y 快照、性能指标、原生 dialog 与 emulate',
  async run(ctx) {
    const { json, call, expectError, textOf, fixtureUrl, fixtureOnly } = ctx;

    const created = await json('new_page', { target: 'browser', url: fixtureUrl, frontend: 'desktop' });
    const pageId = created.page.pageId;
    console.log('fixture new_page:', JSON.stringify(created.page));
    assert.equal(created.page.target, 'browser');
    assert.equal(created.page.url, fixtureUrl);
    // pageId 可省略：缺省使用 select_page 选中的当前页（new_page 已把新页设为选中页）。
    assert.match(textOf(await call('take_snapshot', { maxElements: 10 })), /\[uid=\d+_\d+\]/);

    const once = await json('new_page', {
      target: 'browser', url: new URL('/once', fixtureUrl).href, timeout: 6000,
    });
    assert.equal(once.page.title, 'request-1', 'slow single-use URL must be fetched only once');
    await json('close_page', { pageId: once.page.pageId });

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

    const styles = await json('get_css_styles', { pageId, uid: a11yUid, includeMatchedRules: true });
    assert.ok(styles.matchedRules.some((rule) => rule.selector.includes('#key-button')));
    const pseudo = await json('get_css_styles', { pageId, uid: a11yUid, pseudo: 'before', includeMatchedRules: true });
    assert.ok(pseudo.matchedRules.some((rule) => rule.selector.includes('#key-button::before')));
    const subtree = await call('take_snapshot', {
      pageId, mode: 'accessibility', selector: '#key-button', maxElements: 1,
    });
    assert.equal(subtree.structuredContent.count, 1);
    assert.equal(subtree.structuredContent.truncated, false);
    assert.match(textOf(subtree), /按键目标/);
    assert.deepEqual((await json('evaluate_script', {
      pageId, function: '() => Object.getOwnPropertyNames(window).filter(k => k.startsWith("__syd_"))',
    })).result, []);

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
    // 动作之外的延迟弹窗不再被静默 dismiss：保持 pending，阻塞交互工具并可用 handle_dialog 显式处理。
    await json('click', { pageId, selector: '#delayed-dialog' });
    await new Promise((resolveWait) => setTimeout(resolveWait, 900));
    let dialogList = await json('list_dialogs', { pageId, pageSize: 50 });
    assert.ok(dialogList.total >= 4);
    assert.equal(dialogList.dialogs[0].id, 1);
    const delayedRecord = dialogList.dialogs.find((item) => item.message === '延迟确认');
    assert.ok(delayedRecord, 'list_dialogs should include delayed dialog outside action');
    assert.equal(delayedRecord.action, 'pending');
    assert.equal(delayedRecord.outcome, 'pending');
    // 模态 confirm 阻塞渲染主线程：访问页面 JS 的工具提前报 DIALOG_OPEN 而不是挂起超时。
    await expectError('evaluate_script', { pageId, function: '() => window.__delayedResults' }, 'DIALOG_OPEN');
    await expectError('take_snapshot', { pageId }, 'DIALOG_OPEN');

    await expectError('click', { pageId, selector: '#key-button' }, 'DIALOG_OPEN');
    const pending = (await json('list_pages')).pages.find((p) => p.pageId === pageId);
    assert.equal(pending.pendingDialogId, delayedRecord.id);
    const selected = await json('select_page', { pageId, bringToFront: true });
    assert.equal(selected.page.pendingDialogId, delayedRecord.id);
    await expectError('emulate', { pageId, theme: 'dark' }, 'DIALOG_OPEN');
    await expectError('resize_page', { pageId, width: 900, height: 600 }, 'DIALOG_OPEN');
    const handledLate = await json('handle_dialog', { pageId, id: delayedRecord.id, action: 'dismiss' });
    assert.equal(handledLate.ok, true);
    assert.equal(handledLate.dialog.outcome, 'dismissed');
    assert.deepEqual((await json('evaluate_script', { pageId, function: '() => window.__delayedResults' })).result, [false]);
    await expectError('handle_dialog', { pageId, id: delayedRecord.id, action: 'accept' }, 'DIALOG_NOT_FOUND');
    assert.equal((await json('click', { pageId, selector: '#key-button' })).ok, true);

    // 省略 id 时处理最近一个 pending prompt，并把 promptText 传给页面。
    await json('click', { pageId, selector: '#delayed-prompt' });
    await new Promise((resolveWait) => setTimeout(resolveWait, 900));
    const acceptedLate = await json('handle_dialog', { pageId, action: 'accept', promptText: '事后输入' });
    assert.equal(acceptedLate.dialog.type, 'prompt');
    assert.equal(acceptedLate.dialog.outcome, 'accepted');
    assert.deepEqual((await json('evaluate_script', { pageId, function: '() => window.__delayedPromptResults' })).result, ['事后输入']);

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
        function:
          '() => ({ dark: matchMedia("(prefers-color-scheme: dark)").matches, reduce: matchMedia("(prefers-reduced-motion: reduce)").matches })',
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
  },
};
