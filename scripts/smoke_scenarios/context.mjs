/** 冒烟场景上下文：每个场景使用独立的 MCP server/client，共享同一份夹具地址与临时目录。 */
import assert from 'node:assert/strict';

const SIYUAN_ONLY_TOOLS = new Set(['launch_client', 'sandbox_start', 'sandbox_stop']);
const LEGACY_MP4_TOOL_NAMES = ['screencast_start', 'screencast_stop'];

/**
 * 严格判定“旧版 Chrome 不支持原生 MP4”的合法例外：必须 0 < chromeMajor < 135 且错误码恰为
 * SCREENCAST_UNSUPPORTED；任何现代/未知版本或其它错误码一律抛 AssertionError。
 * 返回的 { chromeMajor, code } 仅用于把 screencast_start/stop 单列为 unsupported，绝不计入成功调用。
 */
export function validateUnsupportedScreencast(chromeMajor, code) {
  assert.ok(
    Number.isInteger(chromeMajor) && chromeMajor > 0 && chromeMajor < 135,
    `本机 Chrome ${chromeMajor} 应支持原生 MP4，却报不支持`
  );
  assert.equal(code, 'SCREENCAST_UNSUPPORTED', `unexpected screencast unsupported code: ${String(code)}`);
  return { chromeMajor, code };
}

/**
 * 汇总完整运行的工具覆盖（默认严格模式，不做任何豁免）：
 * - fixtureOnly=true 时排除 3 个仅思源工具（launch_client / sandbox_*）；
 * - 只有 unsupportedScreencast 再次通过 validateUnsupportedScreencast 严格校验时，才把未被成功调用
 *   的 screencast_start / screencast_stop 从 applicable 移入 unsupported（单列名称与原因，不伪报成功）；
 *   其余任何工具未被调用仍进入 missing，不会被旧版标记吞掉。
 */
export function summarizeToolCoverage(
  registeredToolNames,
  calledTools,
  { fixtureOnly = false, unsupportedScreencast = null } = {}
) {
  const called = calledTools instanceof Set ? calledTools : new Set(calledTools);
  const baseApplicable = fixtureOnly
    ? registeredToolNames.filter((name) => !SIYUAN_ONLY_TOOLS.has(name))
    : [...registeredToolNames];

  const legacy =
    unsupportedScreencast == null
      ? null
      : validateUnsupportedScreencast(unsupportedScreencast.chromeMajor, unsupportedScreencast.code);

  const unsupported = legacy
    ? LEGACY_MP4_TOOL_NAMES.filter((name) => baseApplicable.includes(name) && !called.has(name)).map((name) => ({
        name,
        chromeMajor: legacy.chromeMajor,
        code: legacy.code,
        reason: `Chrome ${legacy.chromeMajor} 不支持原生 MP4（已验证 ${legacy.code} 且未写出文件）`,
      }))
    : [];
  const unsupportedNames = new Set(unsupported.map((item) => item.name));
  const applicable = baseApplicable.filter((name) => !unsupportedNames.has(name));
  const missing = applicable.filter((name) => !called.has(name));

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