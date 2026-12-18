/** daemon 工具函数与动态 CLI 参数生成。 */
import { describe, expect, it } from 'vitest';
import { ALL_TOOLS } from '../src/tools/tools.ts';
import {
  buildToolCliSpec,
  extractToolArgs,
  shieldToolLiteralArgs,
} from '../src/config/tool-cli.ts';
import { mcpOptions } from '../src/config/mcp-options.ts';
import {
  assertValidSessionId,
  getPidFilePath,
  getSocketPath,
  parseDurationMs,
  serializeArgs,
} from '../src/daemon/utils.ts';

describe('daemon utils', () => {
  it('sessionId 只接受十六进制字符与连字符', () => {
    expect(() => assertValidSessionId('')).not.toThrow();
    expect(() => assertValidSessionId('abcd-1234')).not.toThrow();
    expect(() => assertValidSessionId('bad/session')).toThrow(/Invalid sessionId/);
    expect(() => assertValidSessionId('session 1')).toThrow(/Invalid sessionId/);
  });

  it('socket 与 PID 文件路径随 sessionId 隔离', () => {
    const socketA = getSocketPath('aaaa-1111');
    const socketB = getSocketPath('bbbb-2222');
    expect(socketA).not.toBe(socketB);
    expect(socketA).toContain('aaaa-1111');
    expect(getPidFilePath('aaaa-1111')).toMatch(/daemon\.pid$/);
  });

  it('serializeArgs 输出显式启动参数', () => {
    const args = serializeArgs(mcpOptions, {
      target: 'browser',
      headless: false,
      port: 6806,
      viewport: '390x844',
      logFile: 'syd.log',
      electronPort: undefined,
    });
    expect(args).toEqual([
      '--target=browser',
      '--no-headless',
      '--port=6806',
      '--viewport=390x844',
      '--log-file=syd.log',
    ]);
  });

  it('parseDurationMs 支持 s/m/h 并拒绝非法值', () => {
    expect(parseDurationMs('rpc-timeout', '90s')).toBe(90_000);
    expect(parseDurationMs('rpc-timeout', '5m')).toBe(300_000);
    expect(parseDurationMs('rpc-timeout', '1h')).toBe(3_600_000);
    expect(() => parseDurationMs('rpc-timeout', '5')).toThrow(/Invalid rpc-timeout/);
    expect(() => parseDurationMs('rpc-timeout', '0s')).toThrow(/Invalid rpc-timeout/);
  });
});

describe('tool CLI schema derivation', () => {
  const click = ALL_TOOLS.find((tool) => tool.name === 'click')!;
  const drag = ALL_TOOLS.find((tool) => tool.name === 'drag')!;

  it('从 zod schema 推导 flag 类型与枚举', () => {
    const spec = buildToolCliSpec(click);
    const byName = new Map(spec.args.map((arg) => [arg.name, arg]));
    expect(byName.get('pageId')?.kind).toBe('number');
    expect(byName.get('dblClick')?.kind).toBe('boolean');
    expect(byName.get('button')?.kind).toBe('enum');
    expect(byName.get('button')?.option.choices).toEqual(['left', 'right', 'middle']);
    expect(byName.get('selector')?.kind).toBe('text');
  });

  it('对象参数接受 JSON 字符串并提取为对象', () => {
    const spec = buildToolCliSpec(drag);
    const from = spec.args.find((arg) => arg.name === 'from')!;
    const parse = from.option.coerce as (value: unknown) => unknown;
    expect(parse('{"uid":"e1"}')).toEqual({ uid: 'e1' });
    expect(() => parse('not-json')).toThrow(/JSON 对象/);
    const args = extractToolArgs(
      spec,
      { pageId: 1, from: { uid: 'e1' }, to: { selector: '.target' } },
      (value) => value
    );
    expect(args).toEqual({ pageId: 1, from: { uid: 'e1' }, to: { selector: '.target' } });
  });

  it('保护以连字符开头的文本值，不让 yargs 当成 flag', () => {
    const specs = new Map(ALL_TOOLS.map((tool) => [tool.name, buildToolCliSpec(tool)]));
    const shielded = shieldToolLiteralArgs(
      ['fill', '--pageId', '1', '--value', '- hello', '--output-format', 'json'],
      specs
    );
    const placeholder = shielded.argv[4];
    expect(placeholder).not.toBe('- hello');
    expect(shielded.restore(placeholder)).toBe('- hello');
    const fill = specs.get('fill')!;
    expect(
      extractToolArgs(fill, { pageId: 1, value: placeholder }, shielded.restore)
    ).toEqual({ pageId: 1, value: '- hello' });

    const knownFlag = shieldToolLiteralArgs(
      ['click', '--pageId', '1', '--selector', '--uid', 'e1'],
      specs
    );
    expect(knownFlag.argv).toEqual(['click', '--pageId', '1', '--selector', '--uid', 'e1']);
  });
});