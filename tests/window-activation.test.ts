import { describe, expect, it } from 'vitest';
import { activateDesktopWindowByTitle } from '../src/utils/windowActivation.ts';

interface ExecutedCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv | undefined;
}

function recorder(handler?: (command: string) => void) {
  const calls: ExecutedCommand[] = [];
  const run = async (command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> => {
    calls.push({ command, args, env });
    handler?.(command);
  };
  return { calls, run };
}

describe('activateDesktopWindowByTitle', () => {
  it('空标题直接返回 false 且不执行命令', async () => {
    const { calls, run } = recorder();
    await expect(activateDesktopWindowByTitle('  ', { platform: 'win32', run })).resolves.toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('Windows 通过环境变量传标题并调用 powershell 激活窗口', async () => {
    const { calls, run } = recorder();
    await expect(
      activateDesktopWindowByTitle('基期量与现期量 - siyuan - 思源笔记 v3.9.0', { platform: 'win32', run })
    ).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('powershell.exe');
    expect(calls[0]!.args).toContain('-Command');
    expect(calls[0]!.env?.SYD_WINDOW_TITLE).toBe('基期量与现期量 - siyuan - 思源笔记 v3.9.0');
  });

  it('macOS 通过 open -a SiYuan 激活桌面端', async () => {
    const { calls, run } = recorder();
    await expect(activateDesktopWindowByTitle('思源笔记', { platform: 'darwin', run })).resolves.toBe(true);
    expect(calls).toEqual([{ command: 'open', args: ['-a', 'SiYuan'], env: undefined }]);
  });

  it('Linux 优先使用 wmctrl，缺失时回退 xdotool', async () => {
    const fallback = recorder((command) => {
      if (command === 'wmctrl') throw new Error('wmctrl missing');
    });
    await expect(activateDesktopWindowByTitle('思源笔记', { platform: 'linux', run: fallback.run })).resolves.toBe(true);
    expect(fallback.calls.map((call) => call.command)).toEqual(['wmctrl', 'xdotool']);
  });

  it('不支持平台或命令失败时返回 false', async () => {
    const unsupported = recorder();
    await expect(activateDesktopWindowByTitle('思源笔记', { platform: 'freebsd', run: unsupported.run })).resolves.toBe(
      false
    );
    expect(unsupported.calls).toHaveLength(0);

    const failing = recorder(() => {
      throw new Error('activation failed');
    });
    await expect(activateDesktopWindowByTitle('思源笔记', { platform: 'win32', run: failing.run })).resolves.toBe(
      false
    );
  });
});