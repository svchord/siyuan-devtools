/** 场景：MCP 协议面。校验工具清单、初始空页面列表，不启动浏览器。 */
import assert from 'node:assert/strict';

export const scenario = {
  name: 'protocol',
  description: 'MCP 工具清单与只读 list_pages（不启动浏览器）',
  async run(ctx) {
    const listed = await ctx.client.listTools();
    const toolNames = listed.tools.map((tool) => tool.name);
    console.log('tools:', listed.tools.length);
    assert.equal(listed.tools.length, 23);
    ctx.toolNames.push(...toolNames);

    assert.deepEqual(await ctx.jsonStructured('list_pages'), { pages: [] });
  },
};