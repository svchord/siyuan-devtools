/** 工具定义元数据：页面/上下文类别、显式并发策略与 blockedByDialog 行为。 */
import { describe, expect, it, vi } from 'vitest';
import { ALL_TOOLS } from '../src/tools/tools.ts';
import { ToolHandler } from '../src/ToolHandler.ts';
import type { McpContext } from '../src/McpContext.ts';

describe('工具并发策略', () => {
  const byName = new Map(ALL_TOOLS.map((tool) => [tool.name, tool]));

  it('生命周期工具是 context + exclusive', () => {
    for (const name of ['list_pages', 'new_page', 'select_page', 'close_page']) {
      expect(byName.get(name)).toMatchObject({ kind: 'context', concurrency: 'exclusive' });
    }
  });

  it('普通页面工具默认按页串行（concurrency=page）', () => {
    for (const name of [
      'click',
      'hover',
      'fill',
      'type_text',
      'upload_file',
      'press_key',
      'drag',
      'get_css_styles',
      'take_snapshot',
      'take_screenshot',
      'navigate_page',
      'wait_for',
      'list_console_messages',
      'get_console_message',
      'list_network_requests',
      'get_network_request',
      'list_dialogs',
      'handle_dialog',
      'get_performance_metrics',
    ]) {
      expect(byName.get(name)).toMatchObject({ kind: 'page', concurrency: 'page' });
    }
  });

  it('会竞争共享窗口/全局状态的页面工具显式声明 exclusive', () => {
    for (const name of ['evaluate_script', 'emulate', 'resize_page']) {
      expect(byName.get(name)).toMatchObject({ kind: 'page', concurrency: 'exclusive' });
    }
  });

  it('所有页面工具都声明 pageId 字段，只有交互/导航工具声明 blockedByDialog', () => {
    for (const tool of ALL_TOOLS.filter((item) => item.kind === 'page')) {
      expect(tool.inputSchema).toHaveProperty('pageId');
    }
    for (const name of [
      'click',
      'hover',
      'fill',
      'type_text',
      'upload_file',
      'press_key',
      'drag',
      'navigate_page',
      'take_snapshot',
      'get_css_styles',
      'take_screenshot',
      'evaluate_script',
      'wait_for',
      'get_performance_metrics',
    ]) {
      expect(byName.get(name)?.blockedByDialog).toBe(true);
    }
    for (const name of [
      'handle_dialog',
      'list_dialogs',
      'list_console_messages',
      'get_console_message',
      'list_network_requests',
      'get_network_request',
    ]) {
      expect(byName.get(name)?.blockedByDialog).toBeFalsy();
    }
  });

  it('存在 pending 原生弹窗时交互工具提前报 DIALOG_OPEN，handle_dialog 可正常执行', async () => {
    const clickTool = byName.get('click')!;
    const handleTool = byName.get('handle_dialog')!;
    const clickSpy = vi.fn(async () => ({ ok: true }));
    const handleSpy = vi.fn(async () => ({ ok: true }));
    const makeCtx = (): McpContext => ({
      taskQueue: { scheduleTask: async () => ({ release() {} }) },
      pageTaskQueue: () => ({ scheduleTask: async () => ({ release() {} }) }),
      getSelectedPageId: () => 1,
      getPage: () => ({
        hasOpenDialog: () => true,
        dialogCollector: { firstPendingId: () => 7 },
        click: clickSpy,
        handleDialog: handleSpy,
      }),
    } as unknown as McpContext);

    const clickResult = await new ToolHandler(clickTool).handle({ selector: '#x' }, makeCtx());
    expect(clickResult.isError).toBe(true);
    expect(JSON.parse((clickResult.content[0] as { text: string }).text)).toMatchObject({ code: 'DIALOG_OPEN' });
    expect(clickSpy).not.toHaveBeenCalled();

    const handleResult = await new ToolHandler(handleTool).handle({ action: 'accept' }, makeCtx());
    expect(handleResult.isError).not.toBe(true);
    expect(handleSpy).toHaveBeenCalledTimes(1);
  });
});
