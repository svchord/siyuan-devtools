/** 两个真实内核和 Chrome 页面只使用临时夹具，不读取用户笔记。 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const scenario = {
  name: 'sandbox',
  description: '双内核派生、Chrome 外观回放、reloadUI 隔离、停止和清理',
  requiresSiyuan: true,
  async run({ json, rawCall, expectError, tempDir }) {
    const sandboxOnly = process.env.SIYUAN_DEVTOOLS_SANDBOX_ONLY === '1';
    const sourceWorkspace = join(tempDir, 'source');
    const conf = join(sourceWorkspace, 'conf', 'conf.json');
    const settings = JSON.stringify({ lang: 'zh_CN', sync: { enabled: false }, accessAuthCode: '' });
    mkdirSync(dirname(conf), { recursive: true });
    mkdirSync(join(sourceWorkspace, 'data'));
    writeFileSync(conf, settings);
    const active = new Set();
    const start = async (theme, minimal) => {
      const sandbox = await json('sandbox_start', {
        sourceWorkspace, kind: 'theme', packageName: 'syd-smoke-theme', minimal,
      });
      active.add(sandbox.sandboxId);
      assert.equal(sandbox.kernelUrl, 'http://127.0.0.1:' + sandbox.port);
      assert.ok(existsSync(sandbox.installDir));
      const { page } = await json('new_page', {
        target: 'browser', url: sandbox.frontendUrl, theme, isolatedContext: sandbox.sandboxId,
      });
      assert.equal(page.theme, theme);
      return { ...sandbox, pageId: page.pageId };
    };
    const state = async ({ pageId }) => (await json('evaluate_script', {
      pageId, waitForStableDom: false,
      function: `() => ({
        time: performance.timeOrigin, mode: document.documentElement.getAttribute('data-theme-mode'),
        loaded: !!window.siyuan?.config,
      })`,
    })).result;
    const stop = async ({ sandboxId, workspaceDir, port }) => {
      const start = Date.now();
      const result = await json('sandbox_stop', { sandboxId });
      assert.equal(result.stopped, true, result.warning);
      assert.equal(result.cleanupPending, false, result.warning);
      assert.equal(existsSync(dirname(workspaceDir)), false);
      active.delete(sandboxId);
      console.log('stopped', port, Date.now() - start, 'ms, directory removed');
      assert.equal((await json('sandbox_stop', { sandboxId })).alreadyStopped, true);
    };
    try {
      const a = await start('dark', false);
      const b = await start('light', true);
      assert.notEqual(a.port, b.port);
      assert.notEqual(a.workspaceDir, b.workspaceDir);
      await expectError('new_page', { target: 'browser' }, 'AMBIGUOUS_KERNEL');
      if (sandboxOnly) {
        await expectError('navigate_page', { pageId: a.pageId, url: b.frontendUrl }, 'SANDBOX_ONLY');
        assert.equal((await json('list_pages')).pages.find((p) => p.pageId === a.pageId).url, a.frontendUrl);
      }
      const before = await Promise.all([state(a), state(b)]);
      assert.deepEqual(before.map((p) => p.mode), ['dark', 'light']);
      const response = await fetch(a.kernelUrl + '/api/ui/reloadUI', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        signal: AbortSignal.timeout(3000), redirect: 'error',
      });
      assert.ok(response.ok);
      assert.equal((await response.json()).code, 0);
      const deadline = Date.now() + 15_000;
      let after;
      do {
        await sleep(250);
        // 广播可能恰在执行脚本时切换文档，等新文档就绪再比较。
        after = await state(a).catch(() => null);
      } while (Date.now() < deadline && (!after?.loaded || after.time === before[0].time || after.mode !== 'dark'));
      assert.ok(after?.loaded);
      assert.notEqual(after.time, before[0].time);
      assert.equal(after.mode, 'dark');
      assert.deepEqual(await state(b), before[1]);
      console.log('reloadUI', a.port, before[0].time, '->', after.time, after.mode,
        'unchanged', b.port, before[1].time, before[1].mode);
      await stop(b);
      assert.deepEqual((await json('list_pages')).pages.map((p) => p.pageId), [a.pageId]);
      assert.deepEqual(await state(a), after);
      await stop(a);
      assert.deepEqual(await json('list_pages'), { pages: [] });
      await expectError('new_page', { target: 'browser' }, 'SANDBOX_NOT_RUNNING');
      await expectError('new_page', { target: 'browser', url: a.frontendUrl },
        sandboxOnly ? 'SANDBOX_ONLY' : 'SIYUAN_SERVER_UNAVAILABLE');
      assert.equal(readFileSync(conf, 'utf8'), settings);
      assert.deepEqual(readdirSync(join(sourceWorkspace, 'data')), []);
    } finally {
      for (const sandboxId of active) await rawCall('sandbox_stop', { sandboxId });
    }
  },
};
