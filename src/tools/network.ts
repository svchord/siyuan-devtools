/** 网络请求列表与详情。 */
import { z } from 'zod';
import { READ_ONLY } from './categories.ts';
import { definePageTool, pageIdField, type AnyToolDefinition, type ResolvedArgs } from './ToolDefinition.ts';

const pageFields = {
  pageSize: z.number().int().positive().optional().describe('每页条数，默认 20'),
  pageIdx: z.number().int().nonnegative().optional().describe('页码，从 0 开始，默认 0'),
};

export const listNetworkRequestsSchema = {
  pageId: pageIdField,
  resourceTypes: z.array(z.string().min(1)).optional().describe('按资源类型过滤，如 document / stylesheet / script / xhr / fetch'),
  methods: z.array(z.string().min(1)).optional().describe('按 HTTP 方法过滤，如 GET / POST'),
  onlyFailed: z.boolean().optional().describe('只返回失败请求（网络错误或 HTTP 4xx/5xx）'),
  urlContains: z.string().min(1).optional().describe('URL 包含该文本（不区分大小写）'),
  ...pageFields,
};
export type NetworkRequestsArgs = ResolvedArgs<typeof listNetworkRequestsSchema>;

export const getNetworkRequestSchema = {
  pageId: pageIdField,
  id: z.number().int().positive().describe('list_network_requests 返回的请求 id'),
};
export type GetNetworkRequestArgs = ResolvedArgs<typeof getNetworkRequestSchema>;

const listNetworkRequests = definePageTool(listNetworkRequestsSchema);
const getNetworkRequest = definePageTool(getNetworkRequestSchema);

export const networkTools: AnyToolDefinition[] = [
  listNetworkRequests({
    name: 'list_network_requests',
    title: 'List network requests',
    description: '分页列出最近 300 条网络请求摘要，支持 resourceTypes/methods/onlyFailed/urlContains 过滤。',
    annotations: READ_ONLY,
    concurrency: 'page',
    handler: async ({ page, params, signal }) => page.listNetworkRequests(params, signal ? { signal } : {}),
  }),
  getNetworkRequest({
    name: 'get_network_request',
    title: 'Get network request',
    description: '按 id 读取请求/响应头、POST 数据与响应体（大文本写受管文件并回预览与 filePath）。',
    annotations: READ_ONLY,
    concurrency: 'page',
    handler: async ({ page, params, signal }) => page.getNetworkRequest(params, signal ? { signal } : {}),
  }),
];
