import { expect, test } from "vitest";
import {
  type Combo,
  comboLabel,
  comboProblem,
  eventCombo,
  formatCombo,
  type KeyLike,
  keyLabel,
  matchCombo,
  overlaps,
  parseCombo,
} from "./combo";

const ev = (code: string, over: Partial<KeyLike> = {}): KeyLike => ({
  code,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...over,
});
const c = (s: string): Combo => {
  const v = parseCombo(s);
  if (!v) throw new Error(`bad combo ${s}`);
  return v;
};

test("写法：解析与序列化互逆，顺序固定，认不出的返回 null", () => {
  for (const s of ["Mod+KeyK", "Mod+Shift+KeyO", "Alt+Digit", "Alt+Backquote"])
    expect(formatCombo(c(s))).toBe(s);
  expect(c("Mod+Shift+KeyO")).toEqual({
    mod: true,
    alt: false,
    shift: true,
    code: "KeyO",
  });
  for (const s of [
    "",
    "Alt+",
    "alt+KeyA",
    "Shift+Alt+KeyA",
    "Alt+a",
    "Alt+Key A",
  ])
    expect(parseCombo(s)).toBeNull();
});

test("匹配：Mod 在 Mac 是 Cmd、其余是 Ctrl；另一个修饰键一旦按着就不匹配", () => {
  const k = c("Mod+KeyK");
  expect(matchCombo(k, ev("KeyK", { ctrlKey: true }), false)).toEqual({
    n: null,
  });
  expect(matchCombo(k, ev("KeyK", { metaKey: true }), false)).toBeNull();
  expect(matchCombo(k, ev("KeyK", { metaKey: true }), true)).toEqual({
    n: null,
  });
  expect(matchCombo(k, ev("KeyK", { ctrlKey: true }), true)).toBeNull();
  expect(
    matchCombo(k, ev("KeyK", { metaKey: true, ctrlKey: true }), true),
  ).toBeNull();
});

test("匹配：修饰键必须恰好相同（多按一个 Shift / Alt 都不算），按物理键不看字符", () => {
  const o = c("Mod+Shift+KeyO");
  expect(
    matchCombo(o, ev("KeyO", { ctrlKey: true, shiftKey: true }), false),
  ).not.toBeNull();
  expect(matchCombo(o, ev("KeyO", { ctrlKey: true }), false)).toBeNull();
  expect(
    matchCombo(
      o,
      ev("KeyO", { ctrlKey: true, shiftKey: true, altKey: true }),
      false,
    ),
  ).toBeNull();
  expect(
    matchCombo(c("Mod+KeyK"), ev("KeyJ", { ctrlKey: true }), false),
  ).toBeNull();
  expect(matchCombo(c("Mod+KeyK"), ev("KeyK"), false)).toBeNull();
});

test("数字族：Digit1…Digit9 命中并带回 n；0 与别的键不命中", () => {
  const d = c("Alt+Digit");
  for (const n of [1, 5, 9])
    expect(matchCombo(d, ev(`Digit${n}`, { altKey: true }), false)).toEqual({
      n,
    });
  expect(matchCombo(d, ev("Digit0", { altKey: true }), false)).toBeNull();
  expect(matchCombo(d, ev("KeyA", { altKey: true }), false)).toBeNull();
  expect(matchCombo(d, ev("Digit1"), false)).toBeNull();
  // 具体数字键不是数字族
  expect(
    matchCombo(c("Alt+Digit3"), ev("Digit3", { altKey: true }), false),
  ).toEqual({ n: null });
});

test("重叠：修饰键相同且键相同，或数字族与具体数字键", () => {
  expect(overlaps(c("Alt+KeyW"), c("Alt+KeyW"))).toBe(true);
  expect(overlaps(c("Alt+KeyW"), c("Mod+KeyW"))).toBe(false);
  expect(overlaps(c("Alt+Digit"), c("Alt+Digit3"))).toBe(true);
  expect(overlaps(c("Alt+Digit3"), c("Alt+Digit"))).toBe(true);
  expect(overlaps(c("Alt+Digit"), c("Mod+Digit"))).toBe(false);
  expect(overlaps(c("Alt+Digit"), c("Alt+Digit0"))).toBe(false);
  expect(overlaps(c("Alt+Digit"), c("Alt+KeyA"))).toBe(false);
});

test("录键：单独的修饰键不算；其余按当前平台折成 Mod", () => {
  for (const code of ["ControlLeft", "ShiftRight", "AltLeft", "MetaLeft"])
    expect(eventCombo(ev(code, { ctrlKey: true }), false)).toBeNull();
  expect(eventCombo(ev("KeyK", { ctrlKey: true }), false)).toEqual(
    c("Mod+KeyK"),
  );
  expect(eventCombo(ev("KeyK", { metaKey: true }), true)).toEqual(
    c("Mod+KeyK"),
  );
  expect(eventCombo(ev("Backquote", { altKey: true }), true)).toEqual(
    c("Alt+Backquote"),
  );
});

test("能不能当快捷键：要带 Mod 或 Alt；Mod+Alt 一律不收", () => {
  expect(comboProblem(c("Mod+KeyK"))).toBeNull();
  expect(comboProblem(c("Alt+Shift+KeyK"))).toBeNull();
  expect(comboProblem(c("Shift+KeyK"))).toMatch(/Ctrl.*Alt/);
  expect(
    comboProblem({ mod: false, alt: false, shift: false, code: "KeyK" }),
  ).not.toBeNull();
  expect(
    comboProblem({ mod: true, alt: true, shift: false, code: "KeyK" }),
  ).toMatch(/AltGr/);
});

test("显示：Mac 写 Cmd、其余写 Ctrl，不出现平台符号；物理键显示成字符", () => {
  expect(comboLabel(c("Mod+Shift+KeyO"), false)).toBe("Ctrl+Shift+O");
  expect(comboLabel(c("Mod+Shift+KeyO"), true)).toBe("Cmd+Shift+O");
  expect(comboLabel(c("Alt+Digit"), false)).toBe("Alt+1…9");
  expect(comboLabel(c("Alt+Backquote"), false)).toBe("Alt+`");
  expect(comboLabel(c("Mod+Backslash"), false)).toBe("Ctrl+\\");
  expect(comboLabel(c("Alt+ArrowLeft"), false)).toBe("Alt+←");
  expect(comboLabel(c("Mod+Comma"), false)).toBe("Ctrl+,");
  expect(keyLabel("Digit3")).toBe("3");
  expect(keyLabel("F6")).toBe("F6");
});
