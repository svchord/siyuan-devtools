/** CLI 响应格式化：daemon 返回的 CallToolResult 转 JSON/markdown 文本，图片写临时文件并输出路径。 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { isRecord } from '../utils/util.ts';

function getTempFilePath(name: string): string {
  return path.join(os.tmpdir(), 'siyuan-devtools-cli', name);
}

/** 把 daemon 返回的 CallToolResult 格式化为 CLI 文本；图片写入临时文件并输出路径。 */
export async function handleResponse(
  response: CallToolResult,
  format: 'json' | 'md'
): Promise<string> {
  if (response.isError) {
    const text = response.content
      .flatMap((item) => (item.type === 'text' ? [item.text] : []))
      .join(' ');
    if (format === 'md') return text;
    // JSON 输出优先返回结构化错误对象（{code,message}），无法解析时退回纯文本包装。
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) return JSON.stringify(parsed);
    } catch {
      // ignore
    }
    return JSON.stringify({ message: text });
  }
  const chunks: string[] = [];
  const images: Array<{ filePath: string; mimeType: string }> = [];
  for (const content of response.content) {
    if (content.type === 'text') {
      chunks.push(content.text);
    } else if (content.type === 'image') {
      let extension = '.png';
      if (content.mimeType === 'image/jpeg' || content.mimeType === 'image/jpg') extension = '.jpeg';
      else if (content.mimeType === 'image/webp') extension = '.webp';
      const data = Buffer.from(content.data, 'base64');
      const filePath = getTempFilePath(`${randomUUID()}${extension}`);
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(filePath, data);
      images.push({ filePath, mimeType: content.mimeType });
      chunks.push(`Saved to ${filePath}.`);
    } else {
      chunks.push(JSON.stringify(content));
    }
  }
  if (format === 'json') {
    if (response.structuredContent) {
      // 文本类结果（如 take_snapshot）不再在 structuredContent 里重复整段正文，这里从 content 补回 text。
      const textChunks = response.content.flatMap((item) => (item.type === 'text' ? [item.text] : []));
      const text = textChunks.join('\n');
      const hasTextContent = text !== '' && text !== JSON.stringify(response.structuredContent);
      return JSON.stringify({
        ...response.structuredContent,
        ...(!('text' in response.structuredContent) && !('snapshot' in response.structuredContent) && hasTextContent
          ? { text }
          : {}),
        ...(images.length ? { images } : {}),
      });
    }
    return JSON.stringify(chunks);
  }
  return chunks.join(' ');
}
