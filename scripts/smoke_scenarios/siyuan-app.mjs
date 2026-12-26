/** 场景：真实思源桌面端。需要本机可用的思源客户端/内核，--fixture-only 时跳过。 */
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';

export const scenario = {
  name: 'siyuan-app',
  description: '真实思源桌面客户端（默认 electron：attach 已有或 launch）：快照、样式、评估脚本、emulate、截图与控制台',
  requiresSiyuan: true,
  async run(ctx) {
    const { json, call, textOf, tempDir } = ctx;

    // 显式 launch_client（幂等 attach 优先，未运行时 launch），再用默认 electron new_page 采纳主窗口。
    const launched = await json('launch_client', {});
    assert.match(launched.kernelUrl, /^https?:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(launched.kernelUrl, new URL(launched.page.url).origin);
    assert.ok(launched.page.pageId > 0);

    const created = await json('new_page', {});
    const pageId = created.page.pageId;
    console.log('new_page:', JSON.stringify(created.page));
    assert.equal(created.page.target, 'electron');
    assert.equal(created.page.frontend, 'app');
    assert.match(created.page.electronMode, /^(attach|launch)$/);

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
      function:
        '() => ({ title: document.title, w: innerWidth, dpr: devicePixelRatio, frontend: document.documentElement.getAttribute("data-frontend") })',
    });
    console.log('evaluate:', JSON.stringify(evaluated.result));
    assert.ok(evaluated.result.w > 0, `unexpected width: ${evaluated.result.w}`);
    assert.ok(evaluated.result.dpr > 0, `unexpected dpr: ${evaluated.result.dpr}`);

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

    const firstLine = await json('evaluate_script', {
      pageId,
      function:
        '() => (document.body.innerText || "").split("\\n").map((s) => s.trim()).find((s) => s.length >= 2) || document.title',
    });
    assert.ok(typeof firstLine.result === 'string' && firstLine.result.length >= 2);
    const waitResult = await json('wait_for', {
      pageId,
      text: [firstLine.result],
      timeout: 5000,
    });
    console.log('wait_for:', JSON.stringify({ matched: waitResult.matched }));
    assert.equal(waitResult.ok, true);
    assert.equal(waitResult.matched, firstLine.result);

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
      function:
        '() => ({ dark: matchMedia("(prefers-color-scheme: dark)").matches, reduce: matchMedia("(prefers-reduced-motion: reduce)").matches })',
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
    console.log(
      'reload:',
      JSON.stringify({ type: reloaded.page.navigationType, theme: reloaded.page.theme, url: reloaded.page.url })
    );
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

    // 真实客户端共享用户外观：清空本次 snapshot 的 override，恢复到首次 override 前的状态。
    const restored = await json('emulate', { pageId });
    console.log(
      'restored:',
      JSON.stringify({ changes: restored.changes, appearance: restored.appearance })
    );
    assert.equal(restored.appearance.viewport.width, created.page.viewport.width);
    assert.equal(restored.appearance.viewport.height, created.page.viewport.height);
    if (created.page.theme !== null) assert.equal(restored.appearance.themeMode, created.page.theme);
    if (created.page.density !== null) {
      assert.equal(restored.appearance.uiDensity ?? 'default', created.page.density);
    }
  },
};
