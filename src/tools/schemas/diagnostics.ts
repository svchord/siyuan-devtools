/** 控制台、网络请求与原生 JS dialog 查询/处理工具的纯 zod schema 叶层。 */
import { z } from 'zod';
import { pageIdField, pageIdxField, pageSizeField, type PageInput } from './shared.ts';

export const listConsoleMessagesSchema = {
  pageId: pageIdField,
  types: z.array(z.enum(['log', 'debug', 'info', 'error', 'warning'])).optional().describe('只返回这些类型；不传返回全部'),
  pageSize: pageSizeField,
  pageIdx: pageIdxField,
};

export const getConsoleMessageSchema = {
  pageId: pageIdField,
  id: z.number().int().positive().describe('list_console_messages 返回的消息 id'),
};

export const listNetworkRequestsSchema = {
  pageId: pageIdField,
  resourceTypes: z.array(z.string().min(1)).optional().describe('按资源类型过滤，如 document / stylesheet / script / xhr / fetch'),
  methods: z.array(z.string().min(1)).optional().describe('按 HTTP 方法过滤，如 GET / POST'),
  onlyFailed: z.boolean().optional().describe('只返回失败请求（网络错误或 HTTP 4xx/5xx）'),
  urlContains: z.string().min(1).optional().describe('URL 包含该文本（不区分大小写）'),
  pageSize: pageSizeField,
  pageIdx: pageIdxField,
};

export const getNetworkRequestSchema = {
  pageId: pageIdField,
  id: z.number().int().positive().describe('list_network_requests 返回的请求 id'),
};

export const listDialogsSchema = {
  pageId: pageIdField,
  // 保留 dialogs 原有字段顺序（pageIdx 在 pageSize 前）与「分页索引」说明。
  pageIdx: z.number().int().nonnegative().optional().describe('分页索引，从 0 开始，默认 0'),
  pageSize: pageSizeField,
};

export const handleDialogSchema = {
  pageId: pageIdField,
  id: z.number().int().positive().optional().describe('list_dialogs 返回的待处理弹窗 id；省略时处理最近一个待处理弹窗'),
  action: z.enum(['accept', 'dismiss']).describe('处理动作：accept 接受 / dismiss 取消'),
  promptText: z.string().optional().describe('action=accept 且为 prompt 时的输入文本，默认空字符串'),
};

export type ConsoleArgs = PageInput<typeof listConsoleMessagesSchema>;
export type GetConsoleMessageArgs = PageInput<typeof getConsoleMessageSchema>;
export type NetworkRequestsArgs = PageInput<typeof listNetworkRequestsSchema>;
export type GetNetworkRequestArgs = PageInput<typeof getNetworkRequestSchema>;
export type ListDialogsArgs = PageInput<typeof listDialogsSchema>;
export type HandleDialogArgs = PageInput<typeof handleDialogSchema>;
