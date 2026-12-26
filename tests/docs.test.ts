/** 文档守卫：工具名、SKILL 入口与 README 不再漂移回旧 CLI。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '../src/tools/toolNames.ts';
import { ALL_TOOLS } from '../src/tools/tools.ts';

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

  it('tools.md 每个工具的参数列覆盖 schema 全部字段，且没有多余或过期的工具行', () => {
    const rows = new Map<string, string>();
    for (const line of toolsRef.split('\n')) {
      const match = /^\|\s*`([a-z0-9_]+)`\s*\|([^|]*)\|/.exec(line);
      if (match) rows.set(match[1]!, match[2]!);
    }
    expect([...rows.keys()].sort()).toEqual([...TOOL_NAMES].sort());

    // 表格里用「目标字段」缩写指代一组公共元素定位参数。
    const targetFields = new Set(['uid', 'selector', 'blockId', 'dataType', 'dataSubtype']);
    const missing: string[] = [];
    for (const tool of ALL_TOOLS) {
      const paramsCell = rows.get(tool.name) ?? '';
      const tokens = new Set(
        [...paramsCell.matchAll(/`([^`]+)`/g)].map((match) =>
          match[1]!.replace(/\?$/, '').replace(/\[\]$/, '').split(':')[0]!.trim()
        )
      );
      for (const key of Object.keys(tool.inputSchema)) {
        const covered = tokens.has(key) || (paramsCell.includes('目标字段') && targetFields.has(key));
        if (!covered) missing.push(`${tool.name}.${key}`);
      }
    }
    expect(missing, 'tools.md 漏写的 schema 参数；补进参数列或对应说明').toEqual([]);
  });

  it('文档明确沙盒选项与写回语义，宿主可执行文件不作为工具参数', () => {
    for (const doc of [readme, skill, toolsRef, workflowsRef]) {
      expect(doc).toContain('--sandbox-only');
      expect(doc).toContain('linkAssets:true');
      expect(doc).toContain('minimal:true');
    }
    expect(toolsRef).not.toContain('`kernelPath?`');
    expect(readme).toContain('--kernel-path');
    expect(readme).toContain('cleanupPending:true');
  });

  it('package bin 暴露 MCP、skill 安装入口与 sdc 别名', () => {
    expect(pkg.bin).toEqual({
      'siyuan-devtools': './dist/bin/siyuan-devtools-mcp.js',
      'siyuan-devtools-cli': './dist/bin/siyuan-devtools-cli.js',
      sdc: './dist/bin/siyuan-devtools-cli.js',
    });
  });
});
