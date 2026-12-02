// 组合键（一个键位）：修饰键 + 物理键（KeyboardEvent.code）。纯函数，与 React 解耦。
// 字符串写法与服务端 store/keybindings.ts 校验的一致：修饰键固定顺序 Mod、Alt、Shift，再接 code，如 "Mod+Shift+KeyO"。
// Mod 在 macOS 是 Cmd、其余是 Ctrl，所以同一份键位表各平台通用。
// 认物理键而不认字符：macOS 上 Option+W 的 e.key 是 "∑"，输入法组词时 e.key 是 "Process"，e.code 不受影响。
// 数字族写成 "Alt+Digit"（code 就是 Digit）：匹配 Digit1…Digit9，按下的是第几个由 matchCombo 的 n 带回。

export interface Combo {
  mod: boolean;
  alt: boolean;
  shift: boolean;
  code: string;
}

export interface KeyLike {
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/** 数字族的 code：Digit1…Digit9 都算 */
export const DIGITS = "Digit";
const DIGIT_KEY = /^Digit([1-9])$/;
const MODIFIER_KEY = /^(Control|Shift|Alt|Meta|OS)(Left|Right)?$/;

export function parseCombo(s: string): Combo | null {
  const m = /^(Mod\+)?(Alt\+)?(Shift\+)?([A-Z][A-Za-z0-9]{0,15})$/.exec(s);
  return m
    ? { mod: !!m[1], alt: !!m[2], shift: !!m[3], code: m[4] as string }
    : null;
}

export const formatCombo = (c: Combo): string =>
  `${c.mod ? "Mod+" : ""}${c.alt ? "Alt+" : ""}${c.shift ? "Shift+" : ""}${c.code}`;

/** 事件是否命中这个组合；数字族命中时 n 是按下的数字（1…9），其余为 null。修饰键必须恰好相同。 */
export function matchCombo(
  c: Combo,
  e: KeyLike,
  mac: boolean,
): { n: number | null } | null {
  const mod = mac ? e.metaKey : e.ctrlKey;
  const other = mac ? e.ctrlKey : e.metaKey;
  if (other || mod !== c.mod || e.altKey !== c.alt || e.shiftKey !== c.shift)
    return null;
  if (c.code === DIGITS) {
    const d = DIGIT_KEY.exec(e.code);
    return d ? { n: Number(d[1]) } : null;
  }
  return e.code === c.code ? { n: null } : null;
}

/** 两个组合会不会被同一次按键同时命中（数字族与具体数字键算重叠） */
export function overlaps(a: Combo, b: Combo): boolean {
  if (a.mod !== b.mod || a.alt !== b.alt || a.shift !== b.shift) return false;
  if (a.code === b.code) return true;
  return (
    (a.code === DIGITS && DIGIT_KEY.test(b.code)) ||
    (b.code === DIGITS && DIGIT_KEY.test(a.code))
  );
}

/** 录键：把一次按键变成组合；单独按下修饰键（还没按完）返回 null */
export function eventCombo(e: KeyLike, mac: boolean): Combo | null {
  if (MODIFIER_KEY.test(e.code)) return null;
  return {
    mod: mac ? e.metaKey : e.ctrlKey,
    alt: e.altKey,
    shift: e.shiftKey,
    code: e.code,
  };
}

/**
 * 这个组合能不能当快捷键，不能就给原因（中文）。
 * 要带 Ctrl（Mac 上是 Cmd）或 Alt，否则会抢走打字；Ctrl+Alt 在 Windows 上就是 AltGr（输入字符用），所有平台一并不收。
 */
export function comboProblem(c: Combo): string | null {
  if (c.mod && c.alt)
    return "Ctrl+Alt 在 Windows 上等于 AltGr（用来输入字符），换一个组合";
  if (!c.mod && !c.alt)
    return "要带上 Ctrl（Mac 上是 Cmd）或 Alt，不然会抢走打字";
  return null;
}

const PUNCT: Record<string, string> = {
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
};

/** 物理键的显示名：KeyK → K，Digit3 → 3，Backquote → `；数字族显示成 1…9 */
export function keyLabel(code: string): string {
  if (code === DIGITS) return "1…9";
  const named = PUNCT[code];
  if (named) return named;
  const k = /^(?:Key|Digit)(.)$/.exec(code);
  return k ? (k[1] as string) : code;
}

/** 各部分的显示名（Mac 上 Mod 写 Cmd，其余写 Ctrl；界面不用平台符号） */
export function comboParts(c: Combo, mac: boolean): string[] {
  return [
    ...(c.mod ? [mac ? "Cmd" : "Ctrl"] : []),
    ...(c.alt ? ["Alt"] : []),
    ...(c.shift ? ["Shift"] : []),
    keyLabel(c.code),
  ];
}

export const comboLabel = (c: Combo, mac: boolean): string =>
  comboParts(c, mac).join("+");
