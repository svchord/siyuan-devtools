/** 工具名列表（供文档/测试守卫使用，与工具注册表自动同步）。 */
import { ALL_TOOLS } from './tools.ts';

export const TOOL_NAMES = ALL_TOOLS.map((tool) => tool.name);