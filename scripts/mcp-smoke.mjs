/**
 * 本地端到端冒烟（场景化，对齐 Chrome DevTools MCP 的 eval_scenarios 组织方式）：
 * 每个场景独立启动真实 stdio 的 MCP server 与 client，共享本地夹具 HTTP 服务；
 * 覆盖思源桌面端真实页面检查与夹具页全部工具回归（wait_for 超时、伪元素几何、零高弹窗快照、
 * 原生 dialog、语义定位、Accessibility 快照、性能指标、样式来源、网络与多页面路由）。
 *
 * 运行：
 *   node scripts/mcp-smoke.mjs [--fixture-only] [--scenario <name>]... [--list]
 *
 * 加 --fixture-only（或 SIYUAN_DEVTOOLS_SMOKE_FIXTURE_ONLY=1）时跳过需要思源客户端的场景，
 * 只跑本地夹具页，供远程 CI 运行真实 Chrome 的全工具回归。
 * 完整运行会校验所有 MCP 工具都被调用过；用 --scenario 过滤时跳过覆盖校验。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createSmokeContext } from './smoke_scenarios/context.mjs';
import { startFixtureServer } from './smoke_scenarios/fixture-server.mjs';
import { scenario as protocol } from './smoke_scenarios/protocol.mjs';
import { scenario as siyuanApp } from './smoke_scenarios/siyuan-app.mjs';
import { scenario as sandbox } from './smoke_scenarios/sandbox.mjs';
import { scenario as fixtureCore } from './smoke_scenarios/fixture-core.mjs';
import { scenario as fixtureInteraction } from './smoke_scenarios/fixture-interaction.mjs';
import { scenario as fixtureRender } from './smoke_scenarios/fixture-render.mjs';

const SCENARIOS = [protocol, siyuanApp, sandbox, fixtureCore, fixtureInteraction, fixtureRender];
const root = resolve(import.meta.dirname, '..');
const serverBin = join(root, 'dist', 'bin', 'siyuan-devtools-mcp.js');

function parseArgs(argv) {
  const options = {
    fixtureOnly: process.env.SIYUAN_DEVTOOLS_SMOKE_FIXTURE_ONLY === '1',
    list: false,
    help: false,
    selected: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--fixture-only') {
      options.fixtureOnly = true;
    } else if (arg === '--list') {
      options.list = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--scenario') {
      const name = argv[index + 1];
      if (!name) throw new Error('--scenario 需要一个场景名');
      options.selected.push(name);
      index += 1;
    } else if (arg.startsWith('--scenario=')) {
      options.selected.push(arg.slice('--scenario='.length));
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

function printHelp() {
  console.log(`用法: node scripts/mcp-smoke.mjs [--fixture-only] [--scenario <name>]... [--list]`);
  console.log('');
  console.log('场景:');
  for (const scenario of SCENARIOS) {
    const tag = scenario.requiresSiyuan ? '（需要思源客户端，--fixture-only 时跳过）' : '';
    console.log(`  ${scenario.name.padEnd(20)} ${scenario.description}${tag}`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return 0;
  }

  if (options.list) {
    for (const scenario of SCENARIOS) {
      const tag = scenario.requiresSiyuan ? ' [requiresSiyuan]' : '';
      console.log(`${scenario.name}${tag}\t${scenario.description}`);
    }
    return 0;
  }

  const unknown = options.selected.filter((name) => !SCENARIOS.some((scenario) => scenario.name === name));
  if (unknown.length > 0) {
    throw new Error(`未知场景: ${unknown.join(', ')}；可用: ${SCENARIOS.map((item) => item.name).join(', ')}`);
  }
  const selectedByName = SCENARIOS.filter((scenario) => options.selected.includes(scenario.name));
  if (options.fixtureOnly) {
    const blocked = selectedByName.filter((scenario) => scenario.requiresSiyuan);
    if (blocked.length > 0) {
      throw new Error(`--fixture-only 下不能运行需要思源客户端的场景: ${blocked.map((item) => item.name).join(', ')}`);
    }
  }
  const available = SCENARIOS.filter((scenario) => !(options.fixtureOnly && scenario.requiresSiyuan));
  const selected = options.selected.length > 0 ? selectedByName : available;
  if (selected.length === 0) {
    console.log('没有可运行的场景。');
    return 0;
  }

  const fixture = await startFixtureServer();
  const tempDir = mkdtempSync(join(tmpdir(), 'syd-mcp-smoke-'));
  const calledTools = new Set();
  let registeredToolNames = null;
  let failures = 0;

  console.log(`运行 ${selected.length} 个场景: ${selected.map((scenario) => scenario.name).join(', ')}`);
  try {
    for (const scenario of selected) {
      const transport = new StdioClientTransport({
        command: process.execPath,
        // fixture-only 面向无显示环境的自动化回归，显式让 MCP 以无头模式启动 Chrome；
        // 默认是有头模式，在远程 Linux CI 上会因缺少 DISPLAY 直接启动失败。
        args: [serverBin, ...(options.fixtureOnly ? ['--headless'] : [])],
        cwd: root,
        env: { ...process.env, SIYUAN_PORT: process.env.SIYUAN_PORT ?? '6806' },
      });
      const client = new Client({ name: 'siyuan-devtools-smoke', version: '1.0.0' });
      const ctx = createSmokeContext({
        client,
        tempDir,
        fixtureOnly: options.fixtureOnly,
        fixtureUrl: fixture.fixtureUrl,
        secondUrl: fixture.secondUrl,
      });
      const startedAt = Date.now();
      console.log(`\n▶ ${scenario.name} — ${scenario.description}`);
      try {
        await client.connect(transport);
        await scenario.run(ctx);
        for (const name of ctx.calledTools) calledTools.add(name);
        if (ctx.toolNames.length > 0) registeredToolNames = ctx.toolNames;
        console.log(`✔ ${scenario.name} (${Date.now() - startedAt}ms)`);
      } catch (error) {
        failures += 1;
        for (const name of ctx.calledTools) calledTools.add(name);
        if (ctx.toolNames.length > 0) registeredToolNames = ctx.toolNames;
        console.error(`✖ ${scenario.name} (${Date.now() - startedAt}ms)`);
        console.error(error);
      } finally {
        await client.close().catch(() => undefined);
      }
    }
  } finally {
    await fixture.close();
    rmSync(tempDir, { recursive: true, force: true });
  }

  const isFullRun = selected.length === available.length;
  if (failures === 0 && isFullRun) {
    if (!registeredToolNames) {
      failures += 1;
      console.error('完整运行缺少 protocol 场景，无法校验工具覆盖');
    } else {
      // launch_client / sandbox_* 依赖真实思源客户端/内核二进制与主题插件目录，--fixture-only 下不运行对应场景、不纳入覆盖要求。
      const siyuanOnlyTools = new Set(['launch_client', 'sandbox_start', 'sandbox_stop']);
      const expectedToolNames = options.fixtureOnly
        ? registeredToolNames.filter((name) => !siyuanOnlyTools.has(name))
        : registeredToolNames;
      const missingTools = expectedToolNames.filter((name) => !calledTools.has(name));
      if (missingTools.length > 0) {
        failures += 1;
        console.error(`smoke did not call all tools: ${missingTools.join(', ')}`);
      } else {
        console.log(`\ntool coverage: ${expectedToolNames.length - missingTools.length}/${expectedToolNames.length}`);
      }
    }
  }

  if (failures > 0) {
    console.error(`\nSMOKE FAILED (${failures} failed)`);
    return 1;
  }
  console.log(`\nSMOKE OK (${selected.length} scenario${selected.length === 1 ? '' : 's'})`);
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });