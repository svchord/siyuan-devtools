/** 冒烟场景上下文：每个场景使用独立的 MCP server/client，共享同一份夹具地址与临时目录。 */
import assert from 'node:assert/strict';

export function createSmokeContext({ client, tempDir, fixtureOnly, fixtureUrl, secondUrl }) {
  const calledTools = new Set();
  const toolNames = [];

  const textOf = (result) =>
    (result.content ?? [])
      .filter((item) => item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text)
      .join('\n');

  const rawCall = (name, args = {}) => client.callTool({ name, arguments: args });

  const call = async (name, args = {}) => {
    const result = await rawCall(name, args);
    if (result.isError) {
      throw new Error(`${name} failed: ${textOf(result)}`);
    }
    calledTools.add(name);
    return result;
  };

  const json = async (name, args = {}) => JSON.parse(textOf(await call(name, args)));

  const jsonStructured = async (name, args = {}) => {
    const result = await call(name, args);
    const parsed = JSON.parse(textOf(result));
    assert.deepEqual(
      result.structuredContent,
      parsed,
      `${name} structuredContent should mirror JSON text`
    );
    return parsed;
  };

  const expectError = async (name, args, expectedCode) => {
    const result = await rawCall(name, args);
    assert.equal(result.isError, true, `${name} should fail with ${expectedCode}`);
    const payload = JSON.parse(textOf(result));
    assert.equal(payload.code, expectedCode);
    return payload;
  };

  return {
    client,
    tempDir,
    fixtureOnly,
    fixtureUrl,
    secondUrl,
    calledTools,
    toolNames,
    textOf,
    rawCall,
    call,
    json,
    jsonStructured,
    expectError,
  };
}