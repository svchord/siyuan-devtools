/**
 * 浏览器端动画枚举与控制引擎（Web Animations API），单一自包含工厂函数。
 * 通过 page.evaluateHandle(createAnimationEngine) 持有，绝不把 helper 挂到 window，也不引用模块顶层变量。
 * 非 JSON 值（Infinity / null currentTime / 'auto'）显式转为可序列化结构，绝不把 Infinity 原样交给 JSON。
 */

export type AnimationControlAction = 'pause' | 'resume' | 'seek' | 'setPlaybackRate';

export interface AnimationSummaryView {
  index: number;
  id: string | null;
  type: 'css-transition' | 'css-animation' | 'waapi';
  name: string;
  transitionProperty: string | null;
  animationName: string | null;
  playState: string;
  currentTimeMs: number | null;
  playbackRate: number | null;
  startTimeMs: number | null;
  durationMs: number | null;
  infiniteDuration: boolean;
  autoDuration: boolean;
  delayMs: number | null;
  endDelayMs: number | null;
  iterations: number | null;
  iterationsInfinite: boolean;
  progress: number | null;
  easing: string | null;
  target: string;
  pseudoElement: string | null;
  keyframes: Array<Record<string, unknown>>;
  keyframesTruncated: boolean;
}

export interface AnimationListResult {
  scope: string;
  count: number;
  totalCount: number;
  truncated: boolean;
  animations: AnimationSummaryView[];
  measuredPerfNowMs: number;
}

export interface AnimationControlResult {
  ok: boolean;
  action: AnimationControlAction;
  scope: string;
  affectedTotal: number;
  returnedCount: number;
  resultsTruncated: boolean;
  animations: AnimationSummaryView[];
  failures: Array<{ index: number; error: string }>;
  failuresTotal: number;
  hint: string;
}

export interface AnimationEngine {
  list(input: { element: Element | null; subtree: boolean; scopeLabel: string; maxItems: number }): AnimationListResult;
  control(input: {
    element: Element | null;
    subtree: boolean;
    action: AnimationControlAction;
    timeMs?: number;
    playbackRate?: number;
    scopeLabel: string;
  }): AnimationControlResult;
}

export function createAnimationEngine(): AnimationEngine {
  const maxString = 160;
  const clip = (s: string): string => (s.length > maxString ? `${s.slice(0, maxString)}…` : s);
  const brief = (el: unknown): string => {
    if (!el || typeof (el as Element).tagName !== 'string') return '(non-element target)';
    const node = el as Element;
    const tag = node.tagName.toLowerCase();
    const id = node.getAttribute ? node.getAttribute('id') : null;
    const cls = (node.getAttribute && node.getAttribute('class') ? node.getAttribute('class')! : '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((c) => `.${c}`)
      .join('');
    return clip(`${tag}${id ? `#${id}` : ''}${cls}`);
  };
  const numOrNull = (v: unknown): number | null => {
    if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v * 100) / 100;
    if (v !== null && v !== undefined && typeof v !== 'string') {
      const n = Number(v);
      if (Number.isFinite(n)) return Math.round(n * 100) / 100;
    }
    return null;
  };

  function summarize(anim: Animation, index: number): AnimationSummaryView {
    let type: 'css-transition' | 'css-animation' | 'waapi' = 'waapi';
    if ('transitionProperty' in anim) type = 'css-transition';
    else if (typeof CSSAnimation !== 'undefined' && anim instanceof CSSAnimation) type = 'css-animation';
    const transitionProperty = 'transitionProperty' in anim ? String((anim as CSSTransition).transitionProperty || '') || null : null;
    const animationName = 'animationName' in anim ? String((anim as CSSAnimation).animationName || '') || null : null;

    let durationMs: number | null = null;
    let infiniteDuration = false;
    let autoDuration = false;
    let delayMs: number | null = null;
    let endDelayMs: number | null = null;
    let iterations: number | null = null;
    let iterationsInfinite = false;
    let progress: number | null = null;
    let easing: string | null = null;
    if (anim.effect) {
      try {
        const ct = anim.effect.getComputedTiming();
        if (ct.duration === Infinity) infiniteDuration = true;
        else if (ct.duration === 'auto') autoDuration = true;
        else durationMs = numOrNull(ct.duration);
        delayMs = numOrNull(ct.delay);
        endDelayMs = numOrNull(ct.endDelay);
        if (ct.iterations === Infinity) iterationsInfinite = true;
        else iterations = numOrNull(ct.iterations);
        progress = numOrNull(ct.progress);
        if (typeof ct.easing === 'string') easing = clip(ct.easing);
      } catch {
        // effect 已销毁时忽略。
      }
    }

    const keyframes: Array<Record<string, unknown>> = [];
    let keyframesTruncated = false;
    if (anim.effect && typeof (anim.effect as KeyframeEffect).getKeyframes === 'function') {
      try {
        const raw = (anim.effect as KeyframeEffect).getKeyframes();
        const limit = Math.min(raw.length, 24);
        for (let i = 0; i < limit; i++) {
          const kf = raw[i]! as unknown as Record<string, unknown>;
          const props: Record<string, unknown> = {};
          let count = 0;
          for (const key of Object.keys(kf)) {
            if (key === 'offset' || key === 'easing' || key === 'composite' || key === 'computedOffset') continue;
            if (count >= 16) break;
            const value = kf[key];
            if (typeof value === 'string' || typeof value === 'number') {
              props[key] = typeof value === 'string' ? clip(value) : value;
              count++;
            }
          }
          keyframes.push({
            offset: numOrNull(kf.offset),
            computedOffset: numOrNull(kf.computedOffset),
            easing: typeof kf.easing === 'string' ? clip(kf.easing) : null,
            ...(typeof kf.composite === 'string' ? { composite: kf.composite } : {}),
            props,
          });
        }
        keyframesTruncated = raw.length > 24;
      } catch {
        // ignore
      }
    }

    const effect = anim.effect as (KeyframeEffect & { pseudoElement?: string | null }) | null;
    return {
      index,
      id: typeof anim.id === 'string' && anim.id ? clip(anim.id) : null,
      type,
      name: clip(animationName || transitionProperty || '(waapi)'),
      transitionProperty: transitionProperty ? clip(transitionProperty) : null,
      animationName: animationName ? clip(animationName) : null,
      playState: String(anim.playState),
      currentTimeMs: numOrNull(anim.currentTime),
      playbackRate: numOrNull(anim.playbackRate),
      startTimeMs: numOrNull(anim.startTime),
      durationMs,
      infiniteDuration,
      autoDuration,
      delayMs,
      endDelayMs,
      iterations,
      iterationsInfinite,
      progress,
      easing,
      target: brief(effect ? effect.target : null),
      pseudoElement: effect && typeof effect.pseudoElement === 'string' ? clip(effect.pseudoElement) : null,
      keyframes,
      keyframesTruncated,
    };
  }

  return {
    list(input): AnimationListResult {
      const all = input.element
        ? input.element.getAnimations({ subtree: input.subtree })
        : document.getAnimations();
      const max = Math.max(1, Math.min(500, input.maxItems || 200));
      const slice = all.slice(0, max);
      return {
        scope: input.scopeLabel,
        count: slice.length,
        totalCount: all.length,
        truncated: all.length > max,
        animations: slice.map((anim, index) => summarize(anim, index)),
        measuredPerfNowMs: performance.now(),
      };
    },

    control(input): AnimationControlResult {
      const all = input.element
        ? input.element.getAnimations({ subtree: input.subtree })
        : document.getAnimations();

      const failures: Array<{ index: number; error: string }> = [];
      let failuresTotal = 0;
      all.forEach((anim, index) => {
        try {
          if (input.action === 'pause') {
            anim.pause();
          } else if (input.action === 'resume') {
            anim.play();
          } else if (input.action === 'seek') {
            anim.pause();
            anim.currentTime = input.timeMs ?? 0;
          } else if (input.action === 'setPlaybackRate') {
            anim.playbackRate = input.playbackRate ?? 1;
          }
        } catch (cause) {
          failuresTotal += 1;
          if (failures.length < 20) {
            failures.push({ index, error: cause instanceof Error ? cause.message.slice(0, 200) : String(cause) });
          }
        }
      });

      const returned = all.slice(0, 100).map((anim, index) => summarize(anim, index));
      const failuresTruncated = failuresTotal > failures.length;
      const hint =
        input.action === 'pause' || input.action === 'seek'
          ? '目标动画已保持暂停（seek 后停在指定本地时间，可直接 take_screenshot 截图；默认 settle 仍最多等 1.5s 且不会恢复已暂停动画）。查看后请用 control_animations action="resume" 恢复，避免用户桌面停留在暂停态。'
          : input.action === 'setPlaybackRate'
            ? '目标动画播放速率已修改；若是慢放调试，完成后请先用 action="setPlaybackRate" playbackRate=1 再用 action="resume" 恢复正常播放。'
            : '已请求继续播放；若先前设置过非 1 的 playbackRate，需再用 setPlaybackRate(1) 恢复原始速率。';

      return {
        ok: failuresTotal === 0,
        action: input.action,
        scope: input.scopeLabel,
        affectedTotal: all.length,
        returnedCount: returned.length,
        resultsTruncated: all.length > returned.length,
        animations: returned,
        failures,
        failuresTotal,
        hint: failuresTruncated ? `${hint}（部分动画控制失败，failures 列表已截断至前 20 条）` : hint,
      };
    },
  };
}
