// 平台判定：快捷键的主修饰键（macOS 是 ⌘，其余是 Ctrl）与 Option 组合键的取舍都看它。
export const isMac = (platform: string): boolean =>
  /mac|iphone|ipad/i.test(platform);
