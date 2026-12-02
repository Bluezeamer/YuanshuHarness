// 快捷键的动作表：每个可改键位的动作一行（id、中文名、分组、默认键、谁来处理）。
// 默认键与服务端存的「改过的键位」合在一起才是当前键位（keymap.ts）；新增动作在这里加一行、在对应的监听里加一个分支。
// scope：global 由壳（app/shell/Shell.tsx）处理，layout 由工作区布局（features/workspace/layout/useLayoutKeys.ts）处理，
// 后者在设置页、弹窗盖着时不响应，焦点在终端 / 浏览器画面 / 输入框里照常生效。
export type Scope = "global" | "layout";

export interface ActionDef {
  id: string;
  scope: Scope;
  group: string;
  label: string;
  /** 补充一句，设置页行内小字 */
  note?: string;
  /** 默认键（combo.ts 的写法） */
  default: string;
  /** 数字族：键位里只记修饰键，按下的数字决定第几个 */
  digits?: true;
}

const ACTION_LIST = [
  {
    id: "palette.open",
    scope: "global",
    group: "全局",
    label: "打开命令面板",
    default: "Mod+KeyK",
  },
  {
    id: "overview.open",
    scope: "global",
    group: "全局",
    label: "打开会话总览",
    default: "Mod+Shift+KeyO",
  },
  {
    id: "session.new",
    scope: "global",
    group: "全局",
    label: "新建会话",
    note: "按当前工作区的默认配置直接建",
    default: "Mod+KeyN",
  },
  {
    id: "window.new",
    scope: "global",
    group: "全局",
    label: "新建窗口",
    default: "Mod+Shift+KeyN",
  },
  {
    id: "rail.toggle",
    scope: "global",
    group: "全局",
    label: "折叠 / 展开左侧栏",
    default: "Mod+Backslash",
  },
  {
    id: "settings.open",
    scope: "global",
    group: "全局",
    label: "打开设置",
    default: "Mod+Comma",
  },
  {
    id: "window.switch",
    scope: "layout",
    group: "窗口",
    label: "切到第 N 个窗口",
    note: "N 是按下的数字键",
    default: "Mod+Digit",
    digits: true,
  },
  {
    id: "tab.switch",
    scope: "layout",
    group: "窗格与标签",
    label: "切到当前窗格的第 N 个标签",
    note: "N 是按下的数字键",
    default: "Alt+Digit",
    digits: true,
  },
  {
    id: "tab.last",
    scope: "layout",
    group: "窗格与标签",
    label: "回到上一个用过的标签",
    note: "在当前窗格里来回切，连按就是两个标签互换",
    default: "Alt+Backquote",
  },
  {
    id: "tab.prev",
    scope: "layout",
    group: "窗格与标签",
    label: "上一个标签",
    note: "到头后绕回最后一个",
    default: "Alt+BracketLeft",
  },
  {
    id: "tab.next",
    scope: "layout",
    group: "窗格与标签",
    label: "下一个标签",
    note: "到头后绕回第一个",
    default: "Alt+BracketRight",
  },
  {
    id: "tab.close",
    scope: "layout",
    group: "窗格与标签",
    label: "关闭当前标签",
    default: "Alt+KeyW",
  },
  {
    id: "pane.focus.left",
    scope: "layout",
    group: "窗格与标签",
    label: "聚焦左边的窗格",
    default: "Alt+ArrowLeft",
  },
  {
    id: "pane.focus.right",
    scope: "layout",
    group: "窗格与标签",
    label: "聚焦右边的窗格",
    default: "Alt+ArrowRight",
  },
  {
    id: "pane.focus.up",
    scope: "layout",
    group: "窗格与标签",
    label: "聚焦上边的窗格",
    default: "Alt+ArrowUp",
  },
  {
    id: "pane.focus.down",
    scope: "layout",
    group: "窗格与标签",
    label: "聚焦下边的窗格",
    default: "Alt+ArrowDown",
  },
] as const satisfies readonly ActionDef[];

/** 动作 id：处理方按它分支，类型检查保证这张表与处理分支对得上 */
export type ActionId = (typeof ACTION_LIST)[number]["id"];

/** 动作表里的一项（id 收窄成 ActionId） */
export type Action = ActionDef & { id: ActionId };

export const ACTIONS: readonly Action[] = ACTION_LIST;

/** 不能改的固定按键，设置页只读列出（它们跟着具体的控件走，不是全局动作） */
export const FIXED_KEYS: readonly {
  keys: string;
  label: string;
}[] = [
  { keys: "F6 / Shift+F6", label: "在窗格之间轮转焦点" },
  { keys: "← / →", label: "切换窗口（焦点在窗口条上时）" },
  { keys: "F2", label: "重命名当前窗口（焦点在窗口条上时）" },
  { keys: "Enter / Shift+Enter", label: "对话输入框里发送 / 换行" },
  { keys: "Ctrl+S", label: "保存：文件、笔记、画布、设置页" },
  { keys: "Esc", label: "关闭弹窗与浮层、取消编辑" },
];
