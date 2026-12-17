/** 注册 Chrome DevTools MCP 风格的思源细粒度工具。 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BrowserManager } from '../core/browser.ts';
import { jsonResult, runTool, textResult } from './result.ts';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const MUTATING = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const RISKY = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

const targetFields = {
  uid: z.string().min(1).optional().describe('take_snapshot 返回的元素 uid（推荐）'),
  selector: z.string().min(1).optional().describe('CSS 选择器；与 uid 二选一，要求唯一命中'),
};

const targetObject = z.object({
  uid: z.string().min(1).optional().describe('take_snapshot 返回的元素 uid'),
  selector: z.string().min(1).optional().describe('CSS 选择器；与 uid 二选一'),
});

const pageIdField = z.number().int().positive().describe('页面 ID，由 list_pages / new_page 返回');

export function registerTools(server: McpServer, manager: BrowserManager): void {
  server.registerTool(
    'list_pages',
    {
      title: 'List pages',
      description: '列出当前 MCP 会话里跟踪的页面及其 pageId、URL、target（electron/browser）、前端类型、视口、主题、密度；不会启动浏览器或桌面客户端。',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => runTool(async () => ({ pages: await manager.listPages() }))
  );

  server.registerTool(
    'new_page',
    {
      title: 'New page',
      description:
        '打开调试目标。默认 target=electron：连接/启动本机思源桌面客户端并采纳其主窗口（/stage/build/app/）；target=browser：用 Chrome 打开思源前端（默认 desktop=1600x1000，mobile=390x844 并模拟 iPhone 13）。未显式指定 target 时，frontend=desktop/mobile 会自动走 browser；target=electron 只支持 frontend=app，且不接受 url/device/isolatedContext。已运行桌面端未开调试端口时会报 ELECTRON_ATTACH_REQUIRED。',
      inputSchema: {
        target: z
          .enum(['electron', 'browser'])
          .optional()
          .describe('electron=桌面客户端（默认）；browser=Chrome 浏览器。可用 SIYUAN_DEVTOOLS_TARGET 改默认'),
        url: z.string().min(1).optional().describe('仅 browser：显式思源 URL；不传则按 frontend 和 SIYUAN_PORT 拼标准入口（electron 入口由客户端决定）'),
        frontend: z
          .enum(['app', 'desktop', 'mobile'])
          .optional()
          .describe('前端类型：electron 默认/只支持 app；browser 默认 desktop，可 app/desktop/mobile'),
        viewport: z.string().optional().describe('视口 宽x高，如 1600x1000 / 390x844；electron launch 模式调整窗口内容尺寸，attach 模式用 CDP 模拟'),
        device: z.string().min(1).optional().describe('仅 browser：playwright-core 设备名，如 "iPhone 13" / "Pixel 7"；mobile 默认 iPhone 13'),
        theme: z.enum(['light', 'dark']).optional().describe('打开后切换思源明暗主题'),
        density: z.enum(['default', 'compact']).optional().describe('打开后设置思源密度；mobile 不支持 compact'),
        isolatedContext: z.string().min(1).optional().describe('仅 browser：隔离浏览器上下文名称；相同名称共享 cookie/storage'),
        workspace: z.string().min(1).optional().describe('仅 electron launch 模式：指定工作空间路径；不传则用临时工作空间（退出后清理）'),
        timeout: z.number().int().positive().optional().describe('导航/启动与就绪等待超时 ms，默认 20000'),
      },
      annotations: MUTATING,
    },
    async (args) =>
      runTool(async () => ({
        page: await manager.newPage({
          ...(args.target === undefined ? {} : { target: args.target }),
          ...(args.url === undefined ? {} : { url: args.url }),
          ...(args.frontend === undefined ? {} : { frontend: args.frontend }),
          ...(args.viewport === undefined ? {} : { viewport: args.viewport }),
          ...(args.device === undefined ? {} : { device: args.device }),
          ...(args.theme === undefined ? {} : { theme: args.theme }),
          ...(args.density === undefined ? {} : { density: args.density }),
          ...(args.isolatedContext === undefined ? {} : { isolatedContext: args.isolatedContext }),
          ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
          ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
        }),
      }))
  );

  server.registerTool(
    'select_page',
    {
      title: 'Select page',
      description: '把一个已有页面设为当前选中页；可同时把它带到前台（桌面客户端窗口会激活）。',
      inputSchema: {
        pageId: pageIdField,
        bringToFront: z.boolean().optional().describe('是否带到前台，默认 false'),
      },
      annotations: MUTATING,
    },
    async (args) =>
      runTool(async () => ({ page: await manager.selectPage(args.pageId, args.bringToFront === true) }))
  );

  server.registerTool(
    'close_page',
    {
      title: 'Close page',
      description: '关闭指定页面（browser 会关闭标签页；electron 只解除 MCP 跟踪、不关闭桌面窗口）。browser 页面不能关闭最后一个页面。',
      inputSchema: { pageId: pageIdField },
      annotations: MUTATING,
    },
    async (args) => runTool(async () => manager.closePage(args.pageId))
  );

  server.registerTool(
    'navigate_page',
    {
      title: 'Navigate page',
      description:
        '导航页面：type=url 需要 url；back / forward / reload 不需要 url。导航后自动等待思源前端就绪，并重新应用该页之前通过 new_page / emulate 设置的 theme 与 density。',
      inputSchema: {
        pageId: pageIdField,
        type: z.enum(['url', 'back', 'forward', 'reload']).optional().describe('不传时：有 url 按 url，否则按 reload'),
        url: z.string().min(1).optional().describe('type=url 时的目标 http/https URL'),
        timeout: z.number().int().positive().optional().describe('超时 ms，默认 30000'),
      },
      annotations: MUTATING,
    },
    async (args) =>
      runTool(async () => ({
        page: await manager.navigatePage({
          pageId: args.pageId,
          ...(args.type === undefined ? {} : { type: args.type }),
          ...(args.url === undefined ? {} : { url: args.url }),
          ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
        }),
      }))
  );

  server.registerTool(
    'wait_for',
    {
      title: 'Wait for text',
      description: '等待页面文本出现；visible=true 时要求包含该文本的元素可见。',
      inputSchema: {
        pageId: pageIdField,
        text: z.array(z.string().min(1)).min(1).describe('要等待的文本列表，任一命中即可'),
        visible: z.boolean().optional().describe('是否要求元素可见，默认 false'),
        timeout: z.number().int().positive().optional().describe('超时 ms，默认 10000'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool(async () =>
        manager.waitFor({
          pageId: args.pageId,
          text: args.text,
          ...(args.visible === undefined ? {} : { visible: args.visible }),
          ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
        })
      )
  );

  server.registerTool(
    'take_snapshot',
    {
      title: 'Take snapshot',
      description:
        '生成页面的紧凑 DOM 快照，并为可交互/语义元素分配 uid（`[uid=eN]`）。后续 click / hover / fill / get_css_styles / evaluate_script 可传 uid 定位；页面导航或 DOM 变化后 uid 可能失效，需重新 take_snapshot。可用 selector 只抓某个子树，避免整页快照过大。',
      inputSchema: {
        pageId: pageIdField,
        selector: z.string().min(1).optional().describe('只快照该 CSS 选择器命中的子树'),
        verbose: z.boolean().optional().describe('保留参数；默认输出精简的可交互/语义元素'),
        maxElements: z.number().int().positive().optional().describe('最大元素数，默认 300'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool(async () => {
        const snapshot = await manager.takeSnapshot({
          pageId: args.pageId,
          ...(args.selector === undefined ? {} : { selector: args.selector }),
          ...(args.verbose === undefined ? {} : { verbose: args.verbose }),
          ...(args.maxElements === undefined ? {} : { maxElements: args.maxElements }),
        });
        const text = snapshot.text || '(no matching visible elements)';
        return textResult(snapshot.truncated ? `${text}\n# truncated at ${snapshot.count} elements` : text);
      })
  );

  server.registerTool(
    'click',
    {
      title: 'Click',
      description:
        '点击元素。uid 来自 take_snapshot，或用 selector 直接定位（二选一，selector 必须唯一命中）。dblClick=true 双击；includeSnapshot=true 在动作后返回新快照。',
      inputSchema: {
        pageId: pageIdField,
        ...targetFields,
        dblClick: z.boolean().optional().describe('是否双击，默认 false'),
        button: z.enum(['left', 'right', 'middle']).optional().describe('鼠标按键，默认 left'),
        timeout: z.number().int().positive().optional().describe('动作超时 ms'),
        includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
      },
      annotations: MUTATING,
    },
    async (args) =>
      runTool(async () =>
        manager.click({
          pageId: args.pageId,
          ...(args.uid === undefined ? {} : { uid: args.uid }),
          ...(args.selector === undefined ? {} : { selector: args.selector }),
          ...(args.dblClick === undefined ? {} : { dblClick: args.dblClick }),
          ...(args.button === undefined ? {} : { button: args.button }),
          ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
          ...(args.includeSnapshot === undefined ? {} : { includeSnapshot: args.includeSnapshot }),
        })
      )
  );

  server.registerTool(
    'hover',
    {
      title: 'Hover',
      description: '悬停到元素上。uid 来自 take_snapshot，或传唯一命中的 selector；includeSnapshot=true 返回动作后的新快照。',
      inputSchema: {
        pageId: pageIdField,
        ...targetFields,
        timeout: z.number().int().positive().optional().describe('动作超时 ms'),
        includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
      },
      annotations: MUTATING,
    },
    async (args) =>
      runTool(async () =>
        manager.hover({
          pageId: args.pageId,
          ...(args.uid === undefined ? {} : { uid: args.uid }),
          ...(args.selector === undefined ? {} : { selector: args.selector }),
          ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
          ...(args.includeSnapshot === undefined ? {} : { includeSnapshot: args.includeSnapshot }),
        })
      )
  );

  server.registerTool(
    'fill',
    {
      title: 'Fill',
      description:
        '填充输入框、textarea、contenteditable 或选择 select 选项。uid 来自 take_snapshot，或传唯一命中的 selector；value 可为空字符串以清空。',
      inputSchema: {
        pageId: pageIdField,
        ...targetFields,
        value: z.string().describe('输入值；select 传选项 value 或 label'),
        timeout: z.number().int().positive().optional().describe('动作超时 ms'),
        includeSnapshot: z.boolean().optional().describe('动作后是否附带 take_snapshot 文本'),
      },
      annotations: MUTATING,
    },
    async (args) =>
      runTool(async () =>
        manager.fill({
          pageId: args.pageId,
          value: args.value,
          ...(args.uid === undefined ? {} : { uid: args.uid }),
          ...(args.selector === undefined ? {} : { selector: args.selector }),
          ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
          ...(args.includeSnapshot === undefined ? {} : { includeSnapshot: args.includeSnapshot }),
        })
      )
  );

  server.registerTool(
    'press_key',
    {
      title: 'Press key',
      description: '向页面发送按键，如 Enter、Escape、Control+A、ArrowDown。',
      inputSchema: {
        pageId: pageIdField,
        key: z.string().min(1).describe('Playwright 按键名或组合键'),
      },
      annotations: MUTATING,
    },
    async (args) => runTool(async () => manager.pressKey({ pageId: args.pageId, key: args.key }))
  );

  server.registerTool(
    'drag',
    {
      title: 'Drag',
      description: '把 from 指向的元素拖拽到 to 指向的元素；两端均支持 uid（来自 take_snapshot）或唯一 selector。',
      inputSchema: {
        pageId: pageIdField,
        from: targetObject.describe('起点元素'),
        to: targetObject.describe('终点元素'),
        timeout: z.number().int().positive().optional().describe('动作超时 ms'),
      },
      annotations: MUTATING,
    },
    async (args) =>
      runTool(async () =>
        manager.drag({
          pageId: args.pageId,
          from: {
            ...(args.from.uid === undefined ? {} : { uid: args.from.uid }),
            ...(args.from.selector === undefined ? {} : { selector: args.from.selector }),
          },
          to: {
            ...(args.to.uid === undefined ? {} : { uid: args.to.uid }),
            ...(args.to.selector === undefined ? {} : { selector: args.to.selector }),
          },
          ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
        })
      )
  );

  server.registerTool(
    'get_css_styles',
    {
      title: 'Get CSS styles',
      description:
        '读取元素的 computed style、inline style、盒模型、可见性；可按需追加 computedProperties 或读取 CSS 自定义属性（customProperties，如 --b3-theme-background）。常用于确认颜色、尺寸、间距、字体与主题令牌。',
      inputSchema: {
        pageId: pageIdField,
        ...targetFields,
        computedProperties: z
          .array(z.string().min(1))
          .optional()
          .describe('额外要读的 computed style 属性名（kebab-case，如 border-top-width）'),
        customProperties: z.array(z.string().min(1)).optional().describe('要读取的 CSS 自定义属性名（-- 开头）'),
        pseudo: z.enum(['before', 'after']).optional().describe('读取伪元素 ::before / ::after'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool(async () =>
        manager.getCssStyles({
          pageId: args.pageId,
          ...(args.uid === undefined ? {} : { uid: args.uid }),
          ...(args.selector === undefined ? {} : { selector: args.selector }),
          ...(args.computedProperties === undefined ? {} : { computedProperties: args.computedProperties }),
          ...(args.customProperties === undefined ? {} : { customProperties: args.customProperties }),
          ...(args.pseudo === undefined ? {} : { pseudo: args.pseudo }),
        })
      )
  );

  server.registerTool(
    'evaluate_script',
    {
      title: 'Evaluate script',
      description:
        '在页面里执行 JavaScript 并返回 JSON 可序列化结果。format=function（默认）时 function 是函数表达式，args 传 take_snapshot 的 uid 数组作为函数参数；format=script 时 function 是 async 脚本体，需显式 return。任意 JS 执行可改 DOM/发请求，谨慎使用。',
      inputSchema: {
        pageId: pageIdField,
        function: z.string().min(1).describe('函数表达式，如 (el) => el.textContent；或 format=script 时的脚本体'),
        format: z.enum(['function', 'script']).optional().describe('默认 function'),
        args: z.array(z.string().min(1)).optional().describe('函数参数对应的元素 uid 列表（仅 format=function）'),
        waitForStableDom: z.boolean().optional().describe('执行前后是否等待字体/动画落定，默认 true'),
      },
      annotations: RISKY,
    },
    async (args) =>
      runTool(async () =>
        manager.evaluateScript({
          pageId: args.pageId,
          function: args.function,
          ...(args.format === undefined ? {} : { format: args.format }),
          ...(args.args === undefined ? {} : { args: args.args }),
          ...(args.waitForStableDom === undefined ? {} : { waitForStableDom: args.waitForStableDom }),
        })
      )
  );

  server.registerTool(
    'take_screenshot',
    {
      title: 'Take screenshot',
      description:
        '截图整页或指定元素。不传 filePath 时把图片作为 image content 返回；传 filePath（相对当前 cwd）时写入文件并只返回路径/字节数，避免大图占上下文。支持 png / jpeg。',
      inputSchema: {
        pageId: pageIdField,
        ...targetFields,
        fullPage: z.boolean().optional().describe('是否整页截图；与 uid/selector 互斥'),
        format: z.enum(['png', 'jpeg']).optional().describe('默认 png'),
        quality: z.number().int().min(0).max(100).optional().describe('jpeg 质量 0–100'),
        filePath: z.string().min(1).optional().describe('保存路径；相对路径基于 server cwd'),
        omitBackground: z.boolean().optional().describe('是否透明背景，默认 false'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool(async () => {
        const shot = await manager.takeScreenshot({
          pageId: args.pageId,
          ...(args.uid === undefined ? {} : { uid: args.uid }),
          ...(args.selector === undefined ? {} : { selector: args.selector }),
          ...(args.fullPage === undefined ? {} : { fullPage: args.fullPage }),
          ...(args.format === undefined ? {} : { format: args.format }),
          ...(args.quality === undefined ? {} : { quality: args.quality }),
          ...(args.filePath === undefined ? {} : { filePath: args.filePath }),
          ...(args.omitBackground === undefined ? {} : { omitBackground: args.omitBackground }),
        });
        if (shot.filePath) {
          return jsonResult({
            ok: true,
            filePath: shot.filePath,
            mimeType: shot.mimeType,
            bytes: shot.bytes,
          });
        }
        return {
          content: [
            { type: 'image', data: shot.buffer.toString('base64'), mimeType: shot.mimeType },
            { type: 'text', text: JSON.stringify({ ok: true, mimeType: shot.mimeType, bytes: shot.bytes }) },
          ],
        };
      })
  );

  server.registerTool(
    'emulate',
    {
      title: 'Emulate',
      description:
        '调整当前页面的视口与外观：viewport（宽x高）、思源 theme（light/dark）、density（default/compact）、媒体偏好 colorScheme / reducedMotion。electron launch 模式调整桌面窗口内容尺寸（受最小尺寸限制，以返回的 appearance.viewport 为准）；attach 模式与 browser 模式用 CDP 模拟视口。切换前端 desktop/mobile 请用 new_page(target:"browser", frontend:...)。',
      inputSchema: {
        pageId: pageIdField,
        viewport: z.string().optional().describe('视口 宽x高，如 390x844'),
        theme: z.enum(['light', 'dark']).optional().describe('思源主题明暗'),
        density: z.enum(['default', 'compact']).optional().describe('思源 UI 密度'),
        colorScheme: z.enum(['light', 'dark', 'no-preference']).optional().describe('prefers-color-scheme'),
        reducedMotion: z.enum(['reduce', 'no-preference']).optional().describe('prefers-reduced-motion'),
      },
      annotations: MUTATING,
    },
    async (args) =>
      runTool(async () =>
        manager.emulate({
          pageId: args.pageId,
          ...(args.viewport === undefined ? {} : { viewport: args.viewport }),
          ...(args.theme === undefined ? {} : { theme: args.theme }),
          ...(args.density === undefined ? {} : { density: args.density }),
          ...(args.colorScheme === undefined ? {} : { colorScheme: args.colorScheme }),
          ...(args.reducedMotion === undefined ? {} : { reducedMotion: args.reducedMotion }),
        })
      )
  );

  server.registerTool(
    'resize_page',
    {
      title: 'Resize page',
      description: '把页面视口调整为指定宽高（CSS 像素），不改变 DPR / 触摸 / UA。electron launch 模式改桌面窗口内容尺寸（返回实际尺寸），attach/browser 模式用 CDP 模拟。',
      inputSchema: {
        pageId: pageIdField,
        width: z.number().int().positive().describe('宽度 px'),
        height: z.number().int().positive().describe('高度 px'),
      },
      annotations: MUTATING,
    },
    async (args) => runTool(async () => manager.resizePage(args.pageId, args.width, args.height))
  );

  server.registerTool(
    'list_console_messages',
    {
      title: 'List console messages',
      description: '列出当前页面自上次导航以来的 console 与 pageerror 消息，可按类型过滤并分页。',
      inputSchema: {
        pageId: pageIdField,
        types: z
          .array(z.enum(['log', 'debug', 'info', 'error', 'warning']))
          .optional()
          .describe('只返回这些类型；不传返回全部'),
        pageSize: z.number().int().positive().optional().describe('每页条数，默认 20'),
        pageIdx: z.number().int().nonnegative().optional().describe('页码，从 0 开始，默认 0'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool(async () =>
        manager.listConsoleMessages({
          pageId: args.pageId,
          ...(args.types === undefined ? {} : { types: args.types }),
          ...(args.pageSize === undefined ? {} : { pageSize: args.pageSize }),
          ...(args.pageIdx === undefined ? {} : { pageIdx: args.pageIdx }),
        })
      )
  );
}