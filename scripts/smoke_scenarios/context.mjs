/** 冒烟场景上下文：每个场景使用独立的 MCP server/client，共享同一份夹具地址与临时目录。 */
import assert from 'node:assert/strict';

const SIYUAN_ONLY_TOOLS = new Set(['launch_client', 'sandbox_start', 'sandbox_stop']);
const LEGACY_MP4_TOOLS = new Set(['screencast_start', 'screencast_stop']);

/**
 * 仅当错误码为 SCREENCAST_UNSUPPORTED 且 Chrome 满足 0 < major < 135 时才返回 legacy 标记；
 * 先校验错误码（消息带实际错误码），再校验版本，其它错误不会被误报为浏览器版本不支持。
 */
export function validateUnsupportedScreencast(chromeMajor, code) {
  assert.equal(code, 'SCREENCAST_UNSUPPORTED', `screencast_start 返回错误码 ${String(code)}，非 SCREENCAST_UNSUPPORTED`);
  assert.ok(
    Number.isInteger(chromeMajor) && chromeMajor > 0 && chromeMajor < 135,
    `本机 Chrome ${chromeMajor} 应支持原生 MP4，却报不支持`
  );
  return { chromeMajor, code };
}

/**
 * 汇总工具覆盖：calledTools 为成功调用的 Set；fixtureOnly 排除思源专属工具；默认无豁免，
 * 只有 legacy 标记通过二次严格校验时才把未成功调用的两个录屏工具单列为 unsupported。
 */
export function summarizeToolCoverage(
  registeredToolNames,
  calledTools,
  { fixtureOnly = false, unsupportedScreencast = null } = {}
) {
  const legacy =
    unsupportedScreencast == null
      ? null
      : validateUnsupportedScreencast(unsupportedScreencast.chromeMajor, unsupportedScreencast.code);

  const applicable = [];
  const missing = [];
  const unsupported = [];
  for (const name of registeredToolNames) {
    if (fixtureOnly && SIYUAN_ONLY_TOOLS.has(name)) continue;
    if (legacy && LEGACY_MP4_TOOLS.has(name) && !calledTools.has(name)) {
      unsupported.push({
        name,
        chromeMajor: legacy.chromeMajor,
        code: legacy.code,
        reason: `Chrome ${legacy.chromeMajor} 不支持原生 MP4（已验证 ${legacy.code} 且未写出文件）`,
      });
      continue;
    }
    applicable.push(name);
    if (!calledTools.has(name)) missing.push(name);
  }

  return { applicable, missing, unsupported };
}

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
    unsupportedScreencast: null,
    textOf,
    rawCall,
    call,
    json,
    jsonStructured,
    expectError,
  };
}