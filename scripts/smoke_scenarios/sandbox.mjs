/** 场景：真实沙盒内核 + 影子工作空间（需要本机思源安装目录内核二进制；--fixture-only 跳过）。 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

export const scenario = {
  name: 'sandbox',
  description: '沙盒派生、独立内核端口、browser 沙盒页面与沙盒回收（不影响主桌面客户端）',
  requiresSiyuan: true,
  async run(ctx) {
    const { json, expectError } = ctx;
    // 用一个不存在的占位包名，让所有真实主题/插件都作为背景链接进沙盒，不改激活状态。
    const sandbox = await json('sandbox_start', {
      kind: 'theme',
      packageName: 'sdc-smoke-placeholder-theme',
    });
    try {
      assert.match(sandbox.kernelUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.ok(existsSync(sandbox.workspaceDir));
      assert.ok(existsSync(sandbox.env.SIYUAN_THEME_DIR));

      const opened = await json('new_page', {
        target: 'browser',
        url: sandbox.frontendUrl,
        theme: 'dark',
      });
      assert.equal(opened.page.target, 'browser');
      const pageId = opened.page.pageId;

      // 沙盒页是唯一页面：sandbox_stop 也应能正常关闭回收（不触发 LAST_PAGE）。
      const pages = await json('list_pages');
      assert.equal(pages.pages.length, 1);
      assert.equal(pages.pages[0].pageId, pageId);

      const stopped = await json('sandbox_stop', { sandboxId: sandbox.sandboxId });
      assert.equal(stopped.stopped, true);
      assert.equal(stopped.cleanupPending, false);
      assert.equal(existsSync(sandbox.workspaceDir), false);
      assert.deepEqual(await json('list_pages'), { pages: [] });

      const stoppedAgain = await json('sandbox_stop', { sandboxId: sandbox.sandboxId });
      assert.equal(stoppedAgain.alreadyStopped, true);

      // 沙盒停掉后，旧沙盒 URL 已不可达：new_page 报 SIYUAN_SERVER_UNAVAILABLE，不自动拉桌面端。
      await expectError('new_page', { target: 'browser', url: sandbox.frontendUrl }, 'SIYUAN_SERVER_UNAVAILABLE');
    } finally {
      await ctx.rawCall('sandbox_stop', { sandboxId: sandbox.sandboxId });
    }
  },
};
