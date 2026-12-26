/** CLI 选项定义：与 chrome-devtools-mcp 一样，用 yargs 统一生成参数解析与 --help。 */
import type { Options } from 'yargs';

export interface CliArguments {
  target?: 'electron' | 'browser';
  headless?: boolean;
  port?: number;
  url?: string;
  viewport?: string;
  workspace?: string;
  electronPath?: string;
  kernelPath?: string;
  sandboxOnly?: boolean;
  electronPort?: number;
  electronCdpUrl?: string;
  browserChannel?: string;
  allowInsecure?: boolean;
  allowUnrestrictedPaths?: boolean;
  filesystemRoot?: string;
  logFile?: string;
  config?: string;
}

export const mcpOptions: Record<string, Options> = {
  target: {
    type: 'string',
    choices: ['electron', 'browser'],
    describe: '默认页面目标：electron 桌面客户端 / browser Chrome 浏览器（默认 electron）',
  },
  headless: {
    type: 'boolean',
    describe: 'Chrome 使用无头模式；默认有头，--no-headless 可显式恢复有头',
  },
  port: {
    type: 'number',
    describe: '思源内核端口（默认读取 SIYUAN_PORT，未设置时 6806）',
  },
  url: {
    type: 'string',
    describe: 'browser 页面默认使用的思源前端 URL（不可达时不会自动拉起桌面端）',
  },
  viewport: {
    type: 'string',
    describe: 'browser 新页面默认视口尺寸，格式 宽x高，如 1600x1000 / 390x844',
  },
  workspace: {
    type: 'string',
    describe: '启动或连接桌面端时核实的工作空间目录，适用于 launch_client 和 electron new_page',
  },
  electronPath: {
    type: 'string',
    describe: 'SiYuan 桌面客户端可执行文件路径（默认自动发现）',
  },
  sandboxOnly: {
    type: 'boolean',
    describe: '限制工具只打开本会话沙盒的 Chrome 页面，禁用桌面连接和共享目录',
  },
  kernelPath: {
    type: 'string',
    describe: '沙盒 SiYuan-Kernel 可执行文件路径（默认从桌面端安装目录发现）',
  },
  electronPort: {
    type: 'number',
    describe: '连接已有 SiYuan 桌面客户端的远程调试端口（默认读取 DevToolsActivePort）',
  },
  electronCdpUrl: {
    type: 'string',
    describe: '连接已有 SiYuan 桌面客户端的 CDP 地址（优先于 --electron-port）',
  },
  browserChannel: {
    type: 'string',
    describe: 'Playwright Chromium channel（默认 chrome）',
  },
  allowInsecure: {
    type: 'boolean',
    describe: '允许非 loopback 地址使用明文 HTTP（高信任内网才开启）',
  },
  allowUnrestrictedPaths: {
    type: 'boolean',
    describe: '允许 take_screenshot 写入和 upload_file 读取任意路径（默认只允许 cwd、系统临时目录与 --filesystem-root）',
  },
  filesystemRoot: {
    type: 'string',
    describe: '额外允许 take_screenshot 写入和 upload_file 读取的根目录（默认允许 cwd 与系统临时目录）',
  },
  logFile: {
    type: 'string',
    describe: '将诊断日志追加写入指定文件（适用于提交问题定位）',
  },
  config: {
    type: 'string',
    describe: 'JSON 配置文件路径（命令行参数优先于配置文件）',
  },
};

export const CLI_EXAMPLES: Array<[string, string]> = [
  ['$0 --target browser', '默认打开 Chrome 浏览器前端'],
  ['$0 --headless', 'Chrome 使用无头模式'],
  ['$0 --port 6806', '指定思源内核端口'],
  ['$0 --url http://127.0.0.1:6806/stage/build/mobile/', '指定默认前端 URL'],
  ['$0 --viewport 390x844', '指定新页面默认视口'],
  ['$0 --workspace ~/SiYuan/workspace', '启动或连接桌面端时核实指定工作空间'],
  ['$0 --electron-port 9222', '连接已开启远程调试端口的桌面客户端'],
  ['$0 --log-file ./siyuan-devtools.log', '将诊断日志写入文件'],
  ['$0 --config ./siyuan-devtools.json', '从 JSON 配置文件读取参数'],
];
