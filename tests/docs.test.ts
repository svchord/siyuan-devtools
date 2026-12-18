/** 文档守卫：工具名、SKILL 入口与 README 不再漂移回旧 CLI。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '../src/tools/toolNames.ts';

const root = join(import.meta.dirname, '..');

function read(rel: string): string {
  // Windows CI 检出可能带 CRLF，文档断言统一按 LF 文本处理。
  return readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

describe('docs', () => {
  const readme = read('README.md');
  const skill = read('skills/siyuan-devtools/SKILL.md');
  const toolsRef = read('skills/siyuan-devtools/references/tools.md');
  const workflowsRef = read('skills/siyuan-devtools/references/workflows.md');
  const pkg = JSON.parse(read('package.json')) as { bin?: Record<string, string> };

  it('每个工具都出现在 README、SKILL 或 tools.md 参考里', () => {
    for (const name of TOOL_NAMES) {
      expect(readme, `README 缺少 ${name}`).toContain(name);
      expect(toolsRef, `tools.md 缺少 ${name}`).toContain(name);
    }
  });

  it('SKILL 入口保持短小、description 在预算内', () => {
    expect(skill.length).toBeLessThan(5000);
    const match = /^---\n([\s\S]*?)\n---/.exec(skill);
    expect(match).not.toBeNull();
    expect(match![1]!.length).toBeLessThan(500);
    expect(skill).toContain('name: siyuan-devtools');
  });

  it('不再出现旧 CLI 粗粒度命令', () => {
    for (const [name, text] of [
      ['README', readme],
      ['SKILL', skill],
      ['tools.md', toolsRef],
      ['workflows.md', workflowsRef],
    ] as const) {
      expect(text, name).not.toMatch(/siyuan-devtools\s+(read|do|audit|shot|open|ensure|status|reload)\b/);
      expect(text, name).not.toContain('playwright-cli');
    }
  });

  it('package bin 暴露 MCP 与 skill 安装入口', () => {
    expect(pkg.bin?.['siyuan-devtools-mcp']).toBe('./dist/bin/siyuan-devtools-mcp.js');
    expect(pkg.bin?.['siyuan-devtools']).toBe('./dist/bin/siyuan-devtools-mcp.js');
    expect(pkg.bin?.['siyuan-devtools-cli']).toBe('./dist/bin/siyuan-devtools-cli.js');
  });
});