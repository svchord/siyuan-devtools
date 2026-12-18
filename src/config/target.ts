/** 目标选择：electron 桌面客户端 / browser 浏览器，以及前端类型推导。 */
import { UserError } from '../utils/errors.ts';
import { parseFrontend, type Frontend } from './url.ts';

export type TargetKind = 'electron' | 'browser';

export interface TargetChoice {
  target: TargetKind;
  frontend: Frontend;
}

export interface TargetInput {
  target?: TargetKind | undefined;
  frontend?: Frontend | undefined;
  env?: NodeJS.ProcessEnv;
  defaultTarget?: TargetKind | undefined;
}

/** 读取默认目标：未配置时为 electron（桌面客户端优先）。 */
export function parseDefaultTarget(env: NodeJS.ProcessEnv = process.env): TargetKind {
  const raw = env.SIYUAN_DEVTOOLS_TARGET?.trim();
  if (!raw) return 'electron';
  if (raw === 'electron' || raw === 'browser') return raw;
  throw new UserError(`SIYUAN_DEVTOOLS_TARGET 只能是 electron 或 browser：${raw}`, 'INVALID_ARGUMENT');
}

/**
 * 解析 new_page 的 target/frontend：
 * - 不传 target/frontend：默认 electron 桌面客户端（可用 SIYUAN_DEVTOOLS_TARGET=browser 改默认）；
 * - frontend=desktop/mobile：明确是浏览器前端，未显式指定 target 时自动选 browser；
 * - target=electron 只接受 app 前端。
 */
export function resolveTargetChoice(input: TargetInput): TargetChoice {
  const env = input.env ?? process.env;
  const explicitTarget = input.target;
  if (explicitTarget !== undefined && explicitTarget !== 'electron' && explicitTarget !== 'browser') {
    throw new UserError(`未知 target：${String(explicitTarget)}（可用：electron / browser）`, 'INVALID_ARGUMENT');
  }
  const frontend = input.frontend === undefined ? undefined : parseFrontend(input.frontend);

  if (explicitTarget === 'electron') {
    if (frontend !== undefined && frontend !== 'app') {
      throw new UserError('target=electron 只支持 app 前端；desktop/mobile 请用 target=browser', 'INVALID_ARGUMENT');
    }
    return { target: 'electron', frontend: 'app' };
  }

  if (explicitTarget === 'browser') {
    return { target: 'browser', frontend: frontend ?? 'desktop' };
  }

  if (frontend === 'desktop' || frontend === 'mobile') {
    return { target: 'browser', frontend };
  }

  const defaultTarget = input.defaultTarget ?? parseDefaultTarget(env);
  if (frontend === 'app') return { target: defaultTarget, frontend: 'app' };
  return defaultTarget === 'electron'
    ? { target: 'electron', frontend: 'app' }
    : { target: 'browser', frontend: 'desktop' };
}