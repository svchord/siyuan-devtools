/**
 * 沙盒选路与页面归属：只持有内核路由状态（electronOrigin / usedSandbox / sandboxOwners），
 * 按创建时 sandboxId 记录页面归属（弹出页优先继承 opener），负责默认目标/URL 与受限 URL 校验。
 * 沙盒进程生命周期、关闭沙盒下所有页面和桌面连接 kernelOrigin 字段由 McpContext 协调。
 */
import type { Page } from 'playwright-core';
import type { TargetKind } from '../config/target.ts';
import { isLoopbackHost, type Frontend } from '../config/url.ts';
import { UserError } from '../utils/errors.ts';
import type { SandboxInfo } from './SandboxManager.ts';

export type SandboxRouteEntry = Pick<SandboxInfo, 'sandboxId' | 'kernelUrl'>;

export interface SandboxRouterConfig {
  sandboxOnly: boolean;
  target: TargetKind;
  url: string | null;
}

export interface SandboxRouterOptions {
  config: SandboxRouterConfig;
  listSandboxes: () => readonly SandboxRouteEntry[];
}

export class SandboxRouter {
  readonly #config: SandboxRouterConfig;
  readonly #listSandboxes: () => readonly SandboxRouteEntry[];
  #electronOrigin: string | null = null;
  #usedSandbox = false;
  readonly #sandboxOwners = new WeakMap<Page, string>();

  constructor(options: SandboxRouterOptions) {
    this.#config = options.config;
    this.#listSandboxes = options.listSandboxes;
  }

  /** sandbox_start 成功且未被取消后调用：此后默认目标转向 browser，沙盒全停后也不回落配置端口。 */
  noteSandboxStarted(): void {
    this.#usedSandbox = true;
  }

  /** 已核实桌面内核 origin（调用方同时负责设置 conn.kernelOrigin）。 */
  setElectronOrigin(origin: string): void {
    this.#electronOrigin = origin;
    if (this.#listSandboxes().length === 0) this.#usedSandbox = false;
  }

  clearElectronOrigin(): void {
    this.#electronOrigin = null;
  }

  defaultTarget(): TargetKind {
    return this.#usedSandbox || this.#config.sandboxOnly ? 'browser' : this.#config.target;
  }

  defaultBrowserUrl(frontend: Frontend): string | null {
    const active = this.#listSandboxes();
    if (active.length > 1 || (active.length === 1 && this.#electronOrigin)) {
      throw new UserError('有多个内核，请显式指定 url', 'AMBIGUOUS_KERNEL');
    }
    if (active.length) return active[0]!.kernelUrl + '/stage/build/' + frontend + '/';
    if (this.#usedSandbox || this.#config.sandboxOnly) {
      throw new UserError('当前没有运行中的沙盒，请先调用 sandbox_start', 'SANDBOX_NOT_RUNNING');
    }
    return this.#config.url ?? (this.#electronOrigin ? this.#electronOrigin + '/stage/build/' + frontend + '/' : null);
  }

  /** 只有桌面端自动发现的本机双协议端口可以使用同端口的浏览器预览。 */
  localPreviewUrl(url: string): string | null {
    if (this.#config.url || this.#config.sandboxOnly || !this.#electronOrigin || this.#listSandboxes().length) return null;
    const target = new URL(url);
    if (target.origin !== this.#electronOrigin || target.protocol !== 'https:' || !target.port || !isLoopbackHost(target.hostname)) {
      return null;
    }
    target.protocol = 'http:';
    return target.href;
  }

  rememberPageOwner(page: Page, url: string): void {
    const sandbox = this.#sandboxForUrl(url);
    if (sandbox) this.#sandboxOwners.set(page, sandbox.sandboxId);
  }

  /** 浏览器发现页归属：优先继承 opener 的沙盒 ID，否则按当前 URL origin 查找活动沙盒。 */
  inheritOrRememberOwner(page: Page, opener: Page | null): void {
    const owner = opener ? this.#sandboxOwners.get(opener) : undefined;
    if (owner) this.#sandboxOwners.set(page, owner);
    else this.rememberPageOwner(page, page.url());
  }

  isSandboxUrl(url: string, page?: Page): boolean {
    const sandbox = this.#sandboxForUrl(url);
    return !!sandbox && (!page || this.#sandboxOwners.get(page) === sandbox.sandboxId);
  }

  checkSandboxUrl(url: string, page?: Page): void {
    if (!this.isSandboxUrl(url, page)) {
      throw new UserError('请使用当前沙盒返回的 frontendUrl', 'SANDBOX_ONLY');
    }
  }

  /** 受限会话中发现的浏览器页是否允许登记（跨沙盒弹出不归属当前页则拒绝）。 */
  isDiscoveredPageAllowed(page: Page): boolean {
    return !this.#config.sandboxOnly || this.isSandboxUrl(page.url(), page);
  }

  belongsToSandbox(page: Page, sandboxId: string): boolean {
    return this.#sandboxOwners.get(page) === sandboxId;
  }

  #sandboxForUrl(url: string): SandboxRouteEntry | undefined {
    const origin = URL.parse(url)?.origin;
    return this.#listSandboxes().find((item) => item.kernelUrl === origin);
  }
}
