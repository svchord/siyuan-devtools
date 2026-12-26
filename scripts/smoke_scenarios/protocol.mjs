/** 场景：MCP 协议面。校验工具清单、初始空页面列表，连接失败时不拉起桌面端。 */
import assert from 'node:assert/strict';

export const scenario = {
  name: 'protocol',
  description: 'MCP 工具清单与只读 list_pages（连接失败时不拉起桌面端）',
  async run(ctx) {
    const listed = await ctx.client.listTools();
    const toolNames = listed.tools.map((tool) => tool.name);
    console.log('tools:', listed.tools.length);
    assert.equal(new Set(toolNames).size, toolNames.length);
    ctx.toolNames.push(...toolNames);

    assert.deepEqual(await ctx.jsonStructured('list_pages'), { pages: [] });

    // 确定性验证 new_page 不自动拉起桌面端/内核：连不可达端口 1 直接报 SIYUAN_SERVER_UNAVAILABLE。
    await ctx.expectError(
      'new_page',
      { target: 'browser', url: 'http://127.0.0.1:1/stage/build/desktop/' },
      'SIYUAN_SERVER_UNAVAILABLE'
    );
  },
};
