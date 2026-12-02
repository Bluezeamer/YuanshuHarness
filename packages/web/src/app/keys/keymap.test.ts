import { expect, test } from "vitest";
import { ACTIONS } from "./actions";
import { overlaps, parseCombo } from "./combo";
import {
  comboOf,
  conflictOf,
  hintOf,
  type KeyHit,
  keymapStore,
  matchAction,
} from "./keymap";

const ev = (code: string, over: Record<string, boolean> = {}) => ({
  code,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...over,
});
const press = (
  overrides: Record<string, string>,
  scope: "global" | "layout",
  code: string,
  mods: Record<string, boolean>,
  mac = false,
): KeyHit | null => matchAction(overrides, ev(code, mods), mac, scope);
const combo = (s: string) => {
  const c = parseCombo(s);
  if (!c) throw new Error(s);
  return c;
};

test("动作表：id 不重复、默认键都能解析、默认键之间没有冲突、都带 Mod 或 Alt", () => {
  expect(new Set(ACTIONS.map((a) => a.id)).size).toBe(ACTIONS.length);
  const combos = ACTIONS.map((a) => ({ id: a.id, c: combo(a.default) }));
  for (const { c } of combos) expect(c.mod || c.alt).toBe(true);
  for (const [i, a] of combos.entries())
    for (const b of combos.slice(i + 1))
      expect(overlaps(a.c, b.c), `${a.id} / ${b.id}`).toBe(false);
  // 数字族动作的默认键就是数字族
  for (const a of ACTIONS.filter((x) => x.digits))
    expect(parseCombo(a.default)?.code).toBe("Digit");
});

test("默认键位：全局与布局各认各的范围，Ctrl+数字切窗口、Alt+数字切标签", () => {
  const ctrl = { ctrlKey: true };
  expect(press({}, "global", "KeyK", ctrl)).toEqual({
    id: "palette.open",
    n: null,
  });
  expect(press({}, "layout", "KeyK", ctrl)).toBeNull();
  expect(press({}, "global", "KeyO", { ...ctrl, shiftKey: true })?.id).toBe(
    "overview.open",
  );
  expect(press({}, "layout", "Digit3", ctrl)).toEqual({
    id: "window.switch",
    n: 3,
  });
  expect(press({}, "layout", "Digit3", { altKey: true })).toEqual({
    id: "tab.switch",
    n: 3,
  });
  expect(press({}, "layout", "Backquote", { altKey: true })?.id).toBe(
    "tab.last",
  );
  expect(press({}, "layout", "BracketLeft", { altKey: true })?.id).toBe(
    "tab.prev",
  );
  expect(press({}, "layout", "BracketRight", { altKey: true })?.id).toBe(
    "tab.next",
  );
  expect(press({}, "layout", "KeyW", { altKey: true })?.id).toBe("tab.close");
  expect(press({}, "layout", "ArrowLeft", { altKey: true })?.id).toBe(
    "pane.focus.left",
  );
  // Mac：Cmd 当 Mod
  expect(press({}, "layout", "Digit2", { metaKey: true }, true)).toEqual({
    id: "window.switch",
    n: 2,
  });
  expect(press({}, "layout", "Digit2", { ctrlKey: true }, true)).toBeNull();
  // 不在表里的组合
  expect(
    press({}, "layout", "KeyW", { altKey: true, shiftKey: true }),
  ).toBeNull();
  expect(press({}, "layout", "Digit0", { altKey: true })).toBeNull();
});

test("改过的键位：覆盖默认；旧键不再触发；空串取消绑定；写坏了回到默认", () => {
  const o = { "tab.last": "Alt+KeyQ", "tab.close": "", "tab.next": "garbage" };
  expect(press(o, "layout", "KeyQ", { altKey: true })?.id).toBe("tab.last");
  expect(press(o, "layout", "Backquote", { altKey: true })).toBeNull();
  expect(press(o, "layout", "KeyW", { altKey: true })).toBeNull();
  expect(press(o, "layout", "BracketRight", { altKey: true })?.id).toBe(
    "tab.next",
  );
  const close = ACTIONS.find((a) => a.id === "tab.close");
  expect(close && comboOf(o, close)).toBeNull();
});

test("冲突：按当前键位算（含改过的）；数字族与具体数字键冲突；自己不和自己冲突", () => {
  expect(conflictOf({}, "tab.last", combo("Mod+KeyK"))?.id).toBe(
    "palette.open",
  );
  expect(conflictOf({}, "palette.open", combo("Mod+KeyK"))).toBeNull();
  expect(conflictOf({}, "tab.last", combo("Alt+Digit4"))?.id).toBe(
    "tab.switch",
  );
  expect(conflictOf({}, "tab.last", combo("Mod+KeyJ"))).toBeNull();
  // 改走了的键就空出来了；被取消绑定的动作不占键
  expect(
    conflictOf({ "palette.open": "Mod+KeyJ" }, "tab.last", combo("Mod+KeyK")),
  ).toBeNull();
  expect(
    conflictOf({ "palette.open": "" }, "tab.last", combo("Mod+KeyK")),
  ).toBeNull();
});

test("显示文字：Mac 写 Cmd，取消绑定没有提示", () => {
  expect(hintOf({}, "palette.open", false)).toBe("Ctrl+K");
  expect(hintOf({}, "palette.open", true)).toBe("Cmd+K");
  expect(hintOf({}, "window.switch", false)).toBe("Ctrl+1…9");
  expect(hintOf({ "palette.open": "" }, "palette.open", false)).toBeUndefined();
});

test("store：值没变不通知，变了通知所有订阅者", () => {
  let n = 0;
  const off = keymapStore.subscribe(() => n++);
  keymapStore.set({ "tab.last": "Alt+KeyQ" });
  keymapStore.set({ "tab.last": "Alt+KeyQ" });
  expect(n).toBe(1);
  keymapStore.set({});
  expect(n).toBe(2);
  off();
  keymapStore.set({ "tab.last": "" });
  expect(n).toBe(2);
  keymapStore.set({});
});
