/** 网络请求列表与详情（schema 在 ./schemas/diagnostics.ts）。 */
import { READ_ONLY } from './categories.ts';
import { definePageTool, type AnyToolDefinition } from './ToolDefinition.ts';
import { getNetworkRequestSchema, listNetworkRequestsSchema } from './schemas/diagnostics.ts';

const listNetworkRequests = definePageTool(listNetworkRequestsSchema);
const getNetworkRequest = definePageTool(getNetworkRequestSchema);

export const networkTools = [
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
] satisfies AnyToolDefinition[];
