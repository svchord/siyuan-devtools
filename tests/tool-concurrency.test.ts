/** 工具定义元数据：页面/上下文类别与显式并发策略。 */
import { describe, expect, it } from 'vitest';
import { ALL_TOOLS } from '../src/tools/tools.ts';

describe('工具并发策略', () => {
  const byName = new Map(ALL_TOOLS.map((tool) => [tool.name, tool]));

  it('生命周期工具是 context + exclusive', () => {
    for (const name of ['list_pages', 'new_page', 'select_page', 'close_page']) {
      expect(byName.get(name)).toMatchObject({ kind: 'context', concurrency: 'exclusive' });
    }
  });

  it('普通页面工具默认按页串行（concurrency=page）', () => {
    for (const name of ['click', 'hover', 'fill', 'press_key', 'drag', 'get_css_styles', 'take_snapshot', 'take_screenshot', 'navigate_page', 'wait_for', 'list_console_messages', 'get_console_message', 'list_network_requests', 'get_network_request', 'list_dialogs', 'get_performance_metrics']) {
      expect(byName.get(name)).toMatchObject({ kind: 'page', concurrency: 'page' });
    }
  });

  it('会竞争共享窗口/全局状态的页面工具显式声明 exclusive', () => {
    for (const name of ['evaluate_script', 'emulate', 'resize_page']) {
      expect(byName.get(name)).toMatchObject({ kind: 'page', concurrency: 'exclusive' });
    }
  });

  it('所有页面工具都声明 pageId 字段', () => {
    for (const tool of ALL_TOOLS.filter((item) => item.kind === 'page')) {
      expect(tool.inputSchema).toHaveProperty('pageId');
    }
  });
});