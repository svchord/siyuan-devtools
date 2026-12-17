/** 工具注解：只读 / 变更 / 高风险。 */
export const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
export const MUTATING = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
export const RISKY = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;