/** 浏览器端脚本共享类型（仅类型导出，运行时无模块依赖）。 */
export type ThemeMode = 'light' | 'dark';
export type Density = 'default' | 'compact';
export type Pseudo = 'before' | 'after';

export interface SiyuanWindow extends Window {
  siyuan?: {
    isReady?: boolean;
    config?: {
      appearance?: {
        themeDark?: string;
        themeLight?: string;
        compactMode?: boolean;
        mode?: number;
      };
    };
  };
}
