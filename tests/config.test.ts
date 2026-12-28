/** CLI 配置解析：CLI > JSON 配置文件 > 环境变量 > 默认值。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ConfigParser } from '../src/config/ConfigParser.ts';
import { ServerConfig } from '../src/config/ServerConfig.ts';

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('ServerConfig', () => {
  it('未配置时使用思源安全默认值', () => {
    const config = ServerConfig.create({ env: {} });
    expect(config.target).toBe('electron');
    expect(config.headless).toBe(false);
    expect(config.port).toBe('6806');
    expect(config.sandboxOnly).toBe(false);
    expect(config.kernelPath).toBeNull();
    expect(ServerConfig.create({ env: { SIYUAN_DEVTOOLS_KERNEL_PATH: '/kernel' } }).kernelPath).toBe('/kernel');
    expect(ServerConfig.create({
      env: { SIYUAN_DEVTOOLS_KERNEL_PATH: '/kernel' }, cliArgs: { kernelPath: '/cli' },
    }).kernelPath).toBe('/cli');
    expect(config.url).toBeNull();
    expect(config.viewport).toBeNull();
    expect(config.workspace).toBeNull();
    expect(config.electronEndpoint).toEqual({ url: null, explicit: false });
    expect(config.electronExecutablePath).toBeNull();
    expect(config.browserChannel).toBe('chrome');
    expect(config.allowInsecure).toBe(false);
    expect(config.logFile).toBeNull();
    expect(config.configPath).toBeNull();
  });

  it('环境变量作为默认值生效', () => {
    const config = ServerConfig.create({
      env: {
        SIYUAN_DEVTOOLS_TARGET: 'browser',
        SIYUAN_DEVTOOLS_HEADED: '0',
        SIYUAN_PORT: '8899',
        SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE: 'D:\\ws',
        SIYUAN_DEVTOOLS_ELECTRON_PATH: 'D:\\SiYuan\\SiYuan.exe',
        SIYUAN_DEVTOOLS_ELECTRON_PORT: '9333',
        SIYUAN_DEVTOOLS_BROWSER_CHANNEL: 'chrome-beta',
        SIYUAN_DEVTOOLS_ALLOW_INSECURE: '1',
        SIYUAN_DEVTOOLS_LOG_FILE: 'syd.log',
      },
    });
    expect(config.target).toBe('browser');
    expect(config.headless).toBe(true);
    expect(config.port).toBe('8899');
    expect(config.workspace).toBe('D:\\ws');
    expect(config.electronExecutablePath).toBe('D:\\SiYuan\\SiYuan.exe');
    expect(config.electronEndpoint).toEqual({ url: 'http://127.0.0.1:9333', explicit: true });
    expect(config.browserChannel).toBe('chrome-beta');
    expect(config.allowInsecure).toBe(true);
    expect(config.logFile).toBe('syd.log');
  });

  it('CLI 覆盖配置文件与环境变量', () => {
    const config = ServerConfig.create({
      env: { SIYUAN_DEVTOOLS_TARGET: 'electron', SIYUAN_PORT: '7000', SIYUAN_DEVTOOLS_HEADED: '0' },
      fileArgs: {
        target: 'electron',
        port: 7100,
        browserChannel: 'chrome-beta',
        viewport: '1200x800',
        electronCdpUrl: 'http://127.0.0.1:9222',
      },
      cliArgs: {
        target: 'browser',
        headless: false,
        port: 7200,
        url: 'https://example.test/stage/build/desktop/',
        viewport: '390x844',
        workspace: '/tmp/ws',
        electronPath: '/opt/SiYuan/siyuan',
        electronPort: 9444,
        browserChannel: 'chrome',
        allowInsecure: false,
        logFile: '/tmp/syd.log',
        config: '/tmp/config.json',
      },
      configPath: '/tmp/config.json',
    });
    expect(config.target).toBe('browser');
    expect(config.headless).toBe(false);
    expect(config.port).toBe('7200');
    expect(config.url).toBe('https://example.test/stage/build/desktop/');
    expect(config.viewport).toEqual({ width: 390, height: 844 });
    expect(config.workspace).toBe('/tmp/ws');
    expect(config.electronExecutablePath).toBe('/opt/SiYuan/siyuan');
    // CLI 指定 electronPort 时，不应被配置文件或环境中的 CDP URL 覆盖。
    expect(config.electronEndpoint).toEqual({ url: 'http://127.0.0.1:9444', explicit: true });
    expect(config.browserChannel).toBe('chrome');
    expect(config.allowInsecure).toBe(false);
    expect(config.logFile).toBe('/tmp/syd.log');
    expect(config.configPath).toBe('/tmp/config.json');
  });

  it('配置文件覆盖环境变量；--no-headless 显式覆盖 HEADED=0', () => {
    const config = ServerConfig.create({
      env: { SIYUAN_DEVTOOLS_HEADED: '0', SIYUAN_DEVTOOLS_TARGET: 'browser', SIYUAN_PORT: '7000' },
      fileArgs: { target: 'electron', port: 7100, electronPort: 9333 },
      cliArgs: { headless: false },
    });
    expect(config.target).toBe('electron');
    expect(config.headless).toBe(false);
    expect(config.port).toBe('7100');
    expect(config.electronEndpoint).toEqual({ url: 'http://127.0.0.1:9333', explicit: true });
  });

  it('非法端口 / URL / 视口明确报错', () => {
    expect(errorCode(() => ServerConfig.create({ env: {}, cliArgs: { port: 0 } }))).toBe('INVALID_PORT');
    expect(errorCode(() => ServerConfig.create({ env: {}, cliArgs: { port: 70000 } }))).toBe('INVALID_PORT');
    expect(errorCode(() => ServerConfig.create({ env: {}, cliArgs: { url: 'not a url' } }))).toBe('INVALID_URL');
    expect(errorCode(() => ServerConfig.create({ env: {}, cliArgs: { url: 'http://192.168.1.5:6806/' } }))).toBe('INVALID_URL');
    expect(
      ServerConfig.create({ env: {}, cliArgs: { url: 'http://192.168.1.5:6806/', allowInsecure: true } }).url
    ).toBe('http://192.168.1.5:6806/');
    expect(errorCode(() => ServerConfig.create({ env: {}, cliArgs: { viewport: '390' } }))).toBe('INVALID_VIEWPORT');
    expect(errorCode(() => ServerConfig.create({ env: {}, cliArgs: { electronPort: 0 } }))).toBe('ELECTRON_INVALID_ENDPOINT');
  });
});

describe('ConfigParser', () => {
  it('解析 CLI 短横线参数、布尔取反与 choices', () => {
    const parser = new ConfigParser('0.4.0', {
      argv: [
        '--target',
        'browser',
        '--headless',
        '--port',
        '7200',
        '--viewport',
        '390x844',
        '--log-file',
        'syd.log',
        '--electron-path',
        '/opt/SiYuan/siyuan',
        '--electron-port',
        '9333',
        '--browser-channel',
        'chrome-beta',
        '--allow-insecure',
      ],
      env: {},
      exitProcess: false,
    });
    const config = parser.parseConfig();
    expect(config.target).toBe('browser');
    expect(config.headless).toBe(true);
    expect(config.port).toBe('7200');
    expect(config.viewport).toEqual({ width: 390, height: 844 });
    expect(config.logFile).toBe('syd.log');
    expect(config.electronExecutablePath).toBe('/opt/SiYuan/siyuan');
    expect(config.electronEndpoint).toEqual({ url: 'http://127.0.0.1:9333', explicit: true });
    expect(config.browserChannel).toBe('chrome-beta');
    expect(config.allowInsecure).toBe(true);
  });

  it('读取 JSON 配置文件并应用 CLI > 文件 > env 优先级', () => {
    const dir = mkdtempSync(join(tmpdir(), 'syd-config-'));
    try {
      const file = join(dir, 'config.json');
      writeFileSync(
        file,
        `\uFEFF${JSON.stringify({
          target: 'browser',
          port: 7100,
          kernelPath: 'kernel-from-file',
          sandboxOnly: true,
          viewport: '1200x800',
          workspace: join(dir, 'ws'),
          logFile: join(dir, 'file.log'),
        })}`,
        'utf8'
      );
      const parser = new ConfigParser('0.4.0', {
        argv: ['--config', file, '--port', '7200'],
        env: { SIYUAN_DEVTOOLS_TARGET: 'electron', SIYUAN_PORT: '7000' },
        exitProcess: false,
      });
      const config = parser.parseConfig();
      expect(config.configPath).toBe(file);
      expect(config.target).toBe('browser');
      expect(config.port).toBe('7200');
      expect(config.sandboxOnly).toBe(true);
      expect(config.kernelPath).toBe('kernel-from-file');
      expect(config.viewport).toEqual({ width: 1200, height: 800 });
      expect(config.workspace).toBe(join(dir, 'ws'));
      expect(config.logFile).toBe(join(dir, 'file.log'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('配置文件拒绝未知字段、错误类型与非法 JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'syd-config-'));
    try {
      const cases: Array<[string, string]> = [
        ['unknown.json', JSON.stringify({ nope: true })],
        ['type.json', JSON.stringify({ port: '6806' })],
        ['target.json', JSON.stringify({ target: 'webkit' })],
        ['array.json', '[]'],
        ['broken.json', '{'],
        ['proto-ctor.json', '{"constructor": 1}'],
        ['proto-tostring.json', '{"toString": "x"}'],
        ['proto-hasown.json', '{"hasOwnProperty": true}'],
        ['proto-key.json', '{"__proto__": {"polluted": true}}'],
      ];
      for (const [name, content] of cases) {
        const file = join(dir, name);
        writeFileSync(file, content, 'utf8');
        const parser = new ConfigParser('0.4.0', {
          argv: ['--config', file],
          env: {},
          exitProcess: false,
        });
        expect(() => parser.parseConfig(), name).toThrow(/Invalid JSON config file/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('未知 CLI 参数向 stderr 发出警告但不影响启动', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const parser = new ConfigParser('0.4.0', {
        argv: ['--unknown-flag', '--target', 'browser'],
        env: {},
        exitProcess: false,
      });
      const config = parser.parseConfig();
      expect(config.target).toBe('browser');
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('Unknown arguments: --unknownFlag'));
    } finally {
      spy.mockRestore();
    }
  });
});
describe('ServerConfig 输出路径策略', () => {
  it('默认受限；env 与 CLI 可开启 / 追加根目录', () => {
    const def = ServerConfig.create({ env: {} });
    expect(def.allowUnrestrictedPaths).toBe(false);
    expect(def.filesystemRoot).toBeNull();

    const fromEnv = ServerConfig.create({
      env: { SIYUAN_DEVTOOLS_ALLOW_UNRESTRICTED_PATHS: '1', SIYUAN_DEVTOOLS_FILESYSTEM_ROOT: '/tmp/shots' },
    });
    expect(fromEnv.allowUnrestrictedPaths).toBe(true);
    expect(fromEnv.filesystemRoot).toBe('/tmp/shots');

    const fromCli = ServerConfig.create({
      env: { SIYUAN_DEVTOOLS_ALLOW_UNRESTRICTED_PATHS: '1' },
      cliArgs: { allowUnrestrictedPaths: false, filesystemRoot: '/tmp/other' },
    });
    expect(fromCli.allowUnrestrictedPaths).toBe(false);
    expect(fromCli.filesystemRoot).toBe('/tmp/other');
  });
});
