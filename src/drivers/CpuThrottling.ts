/** CPU 节流组合 helper：复用调用方提供的 CDP session 获取器，记住实际生效 session，未使用不发恢复指令。 */
import type { CDPSession } from 'playwright-core';
import { UserError } from '../utils/errors.ts';

export class CpuThrottlingController {
  readonly #ensureCdp: () => Promise<CDPSession>;
  #activeCdp: CDPSession | null = null;
  #appliedRate: number | null = null;

  constructor(ensureCdp: () => Promise<CDPSession>) {
    this.#ensureCdp = ensureCdp;
  }

  async setRate(rate: number): Promise<void> {
    if (!Number.isFinite(rate) || rate < 1) {
      throw new UserError(`cpuThrottlingRate 必须是 >=1 的有限数：${String(rate)}`, 'INVALID_ARGUMENT');
    }
    const cdp = await this.#ensureCdp();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    this.#activeCdp = cdp;
    this.#appliedRate = rate;
  }

  /** 尽力恢复为 1；失败时保留记录供 dispose 重试。 */
  async resetBestEffort(): Promise<void> {
    const cdp = this.#activeCdp;
    if (!cdp || this.#appliedRate === null || this.#appliedRate === 1) return;
    try {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
      this.#appliedRate = 1;
    } catch {
      // 尽力恢复；会话断开时忽略。
    }
  }

  /** dispose 用：先在曾生效的 session 上恢复 1（忽略失败），再清空记录供调用方随后 detach session。 */
  async disposeBestEffort(): Promise<void> {
    const cdp = this.#activeCdp;
    this.#activeCdp = null;
    if (!cdp || this.#appliedRate === null || this.#appliedRate === 1) {
      this.#appliedRate = null;
      return;
    }
    this.#appliedRate = null;
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => undefined);
  }
}
