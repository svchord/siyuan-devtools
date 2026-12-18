/** 前端 URL 与端口校验。 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  frontendUrl,
  frontendUrlFromAppUrl,
  isSiyuanAppUrl,
  isSiyuanFrontendUrl,
  parseFrontend,
  parsePort,
  validateUrl,
} from '../src/config/url.ts';

const ORIGINAL_PORT = process.env.SIYUAN_PORT;
const ORIGINAL_INSECURE = process.env.SIYUAN_DEVTOOLS_ALLOW_INSECURE;

beforeEach(() => {
  delete process.env.SIYUAN_PORT;
  delete process.env.SIYUAN_DEVTOOLS_ALLOW_INSECURE;
});

afterEach(() => {
  if (ORIGINAL_PORT === undefined) delete process.env.SIYUAN_PORT;
  else process.env.SIYUAN_PORT = ORIGINAL_PORT;
  if (ORIGINAL_INSECURE === undefined) delete process.env.SIYUAN_DEVTOOLS_ALLOW_INSECURE;
  else process.env.SIYUAN_DEVTOOLS_ALLOW_INSECURE = ORIGINAL_INSECURE;
});

describe('frontendUrl', () => {
  it('显式 url 优先于端口', () => {
    process.env.SIYUAN_PORT = '1234';
    expect(frontendUrl('desktop', 'https://example.test/')).toBe('https://example.test/');
  });

  it('非 loopback 的 http URL 被拒绝，允许 https 或显式放行', () => {
    expect(() => frontendUrl('desktop', 'http://example.test/')).toThrow('非 loopback 地址必须用 https');
    expect(() => frontendUrl('desktop', 'ftp://example.test/')).toThrow('只支持 http/https');
    expect(() => frontendUrl('desktop', 'http://user:pass@127.0.0.1:6806/')).toThrow('不能包含用户名或密码');
    expect(() => frontendUrl('desktop', 'not a url')).toThrow('URL 不合法');
    process.env.SIYUAN_DEVTOOLS_ALLOW_INSECURE = '1';
    expect(frontendUrl('desktop', 'http://192.168.1.5:6806/')).toBe('http://192.168.1.5:6806/');
  });

  it('缺省按 SIYUAN_PORT 拼，未设置时 6806', () => {
    process.env.SIYUAN_PORT = '8899';
    expect(frontendUrl('mobile')).toBe('http://127.0.0.1:8899/stage/build/mobile/');
    delete process.env.SIYUAN_PORT;
    expect(frontendUrl('desktop')).toBe('http://127.0.0.1:6806/stage/build/desktop/');
  });

  it('SIYUAN_PORT 非法时立刻报错', () => {
    for (const port of ['abc', '70000', '0', '-1']) {
      process.env.SIYUAN_PORT = port;
      expect(() => frontendUrl('desktop'), port).toThrow('SIYUAN_PORT');
    }
  });
});

describe('parsePort / parseFrontend / validateUrl', () => {
  it('parsePort 缺省与去空白', () => {
    expect(parsePort(undefined)).toBe('6806');
    expect(parsePort('   ')).toBe('6806');
    expect(parsePort(' 8899 ')).toBe('8899');
  });

  it('parseFrontend 接受 app/desktop/mobile', () => {
    expect(parseFrontend(undefined)).toBe('desktop');
    expect(parseFrontend('app')).toBe('app');
    expect(parseFrontend('mobile')).toBe('mobile');
    expect(() => parseFrontend('tablet')).toThrow('未知前端');
  });

  it('isSiyuanFrontendUrl / isSiyuanAppUrl 识别桌面客户端入口', () => {
    expect(isSiyuanFrontendUrl('https://127.0.0.1:16807/stage/build/app/?v=3.9.0')).toBe(true);
    expect(isSiyuanAppUrl('https://127.0.0.1:16807/stage/build/app/?v=3.9.0')).toBe(true);
    expect(isSiyuanFrontendUrl('http://127.0.0.1:6806/stage/build/mobile/')).toBe(true);
    expect(isSiyuanAppUrl('http://127.0.0.1:6806/stage/build/mobile/')).toBe(false);
    expect(isSiyuanFrontendUrl('https://example.test/')).toBe(false);
    expect(isSiyuanFrontendUrl('not a url')).toBe(false);
  });

  it('frontendUrl 支持 app 前端', () => {
    expect(frontendUrl('app')).toBe('http://127.0.0.1:6806/stage/build/app/');
  });

  it('frontendUrlFromAppUrl 从桌面 app 入口推导同端口浏览器入口', () => {
    expect(frontendUrlFromAppUrl('mobile', 'https://127.0.0.1:62760/stage/build/app/?v=3.9.0')).toBe(
      'http://127.0.0.1:62760/stage/build/mobile/'
    );
    expect(frontendUrlFromAppUrl('desktop', 'http://127.0.0.1:6806/stage/build/app/')).toBe(
      'http://127.0.0.1:6806/stage/build/desktop/'
    );
    expect(frontendUrlFromAppUrl('mobile', 'http://127.0.0.1:6806/stage/build/mobile/')).toBeNull();
    expect(frontendUrlFromAppUrl('mobile', 'not a url')).toBeNull();
  });

  it('validateUrl 归一化 URL', () => {
    expect(validateUrl('https://notes.test/siyuan')).toBe('https://notes.test/siyuan');
    expect(() => validateUrl('javascript:alert(1)')).toThrow('只支持 http/https');
  });
});

