/**
 * 浏览器端函数：每个导出函数都会单独传给 page.evaluate() / locator.evaluate()，
 * 函数体内不能引用模块作用域里的其他变量或 helper——所有辅助逻辑必须写在函数自己的内部。
 */

import type { SiyuanWindow } from './types.ts';

/** 思源前端是否已经完成启动。 */
export function ready(): boolean {
  const w = window as SiyuanWindow;
  return Boolean(w.siyuan?.isReady === true && document.documentElement.getAttribute('data-frontend'));
}

/** 等待字体、有限动画/过渡与双 rAF 落定；无限动画跳过，所有等待带超时兜底。 */
export async function settle(): Promise<boolean> {
  const rAF = (): Promise<void> =>
    new Promise((resolve) => {
      if (typeof requestAnimationFrame !== 'function') {
        resolve();
        return;
      }
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        resolve();
      };
      // 后台/不可见窗口的 rAF 可能被节流或暂停，超时后不再等待。
      timer = setTimeout(finish, 500);
      requestAnimationFrame(() => requestAnimationFrame(finish));
    });
  try {
    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready, new Promise((resolve) => setTimeout(resolve, 1500))]);
    }
  } catch {
    // ignore
  }
  try {
    const animations = typeof document.getAnimations === 'function' ? document.getAnimations() : [];
    const finite = animations.filter((animation) => {
      try {
        const timing = animation.effect ? animation.effect.getComputedTiming() : null;
        return !timing || timing.iterations !== Infinity;
      } catch {
        return false;
      }
    });
    if (finite.length) {
      await Promise.race([
        Promise.all(finite.map((animation) => Promise.resolve(animation.finished).catch(() => true))),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
  } catch {
    // ignore
  }
  await rAF();
  return true;
}

/**
 * 等待 DOM 短时间不再变化（MutationObserver 静默窗口），带硬超时。
 * 用于动作后的默认稳定性等待；纯动画/视觉校验仍用 settle()。
 */
export function waitForDomStable(options: { quietMs?: number; timeout?: number } = {}): Promise<void> {
  const quietMs = options.quietMs ?? 120;
  const timeout = options.timeout ?? 1000;
  return new Promise((resolve) => {
    if (typeof MutationObserver !== 'function' || !document.documentElement) {
      resolve();
      return;
    }
    let done = false;
    let quietTimer: ReturnType<typeof setTimeout> | null = null;
    let maxTimer: ReturnType<typeof setTimeout> | null = null;
    const observer = new MutationObserver(() => {
      schedule();
    });
    const finish = (): void => {
      if (done) return;
      done = true;
      if (quietTimer !== null) clearTimeout(quietTimer);
      if (maxTimer !== null) clearTimeout(maxTimer);
      observer.disconnect();
      resolve();
    };
    const schedule = (): void => {
      if (done) return;
      if (quietTimer !== null) clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, quietMs);
    };
    try {
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
    } catch {
      resolve();
      return;
    }
    maxTimer = setTimeout(finish, timeout);
    schedule();
  });
}
