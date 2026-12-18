/** 浏览器模式配置：默认有头显示窗口，便于观察调试过程。 */
export function isBrowserHeaded(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.SIYUAN_DEVTOOLS_HEADED ?? '').trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'no' && raw !== 'off';
}