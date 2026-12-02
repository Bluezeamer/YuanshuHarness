import { expect, test } from "vitest";
import {
  activateTab,
  addTabToPane,
  closeTab,
  defaultWindow,
  newTab,
  panesOf,
} from "../model/l2";
import { mkCtx, val } from "../model/testkit";
import type { Window, WindowState } from "../model/types";
import { createTabTrail } from "./tabTrail";

const ctx = mkCtx();
const st = (win: Window): WindowState => ({ list: [win], active: 0 });
const paneOf = (win: Window) =>
  panesOf(win)[0] as NonNullable<ReturnType<typeof panesOf>[0]>;

/** 一个窗格里三个标签：a（初始）、b、c；当前在 c */
function three() {
  let win = defaultWindow(ctx, []);
  const pid = paneOf(win).pid;
  const a = paneOf(win).tabs[0]?.id as string;
  const b = newTab(ctx, "chat");
  const c = newTab(ctx, "chat");
  win = val(addTabToPane(win, pid, b));
  win = val(addTabToPane(win, pid, c));
  return { win, pid, a, b: b.id, c: c.id };
}

test("换标签后，旧的那个成为上一个；切回去之后两个标签互换", () => {
  const trail = createTabTrail();
  let { win, pid, a, b, c } = three();
  win = val(activateTab(win, pid, a));
  trail.observe("w", st(win));
  expect(trail.previous(paneOf(win))).toBeNull(); // 刚开始记，还没有「上一个」
  win = val(activateTab(win, pid, c));
  trail.observe("w", st(win));
  expect(trail.previous(paneOf(win))).toBe(a);
  win = val(activateTab(win, pid, a)); // 切到上一个
  trail.observe("w", st(win));
  expect(trail.previous(paneOf(win))).toBe(c); // 再来一次就回去
  win = val(activateTab(win, pid, b));
  trail.observe("w", st(win));
  expect(trail.previous(paneOf(win))).toBe(a);
});

test("没换标签（只是别的字段变了）不动记录；上一个被关掉就当没有", () => {
  const trail = createTabTrail();
  let { win, pid, a, b } = three();
  win = val(activateTab(win, pid, a));
  trail.observe("w", st(win));
  win = val(activateTab(win, pid, b));
  trail.observe("w", st(win));
  trail.observe("w", st({ ...win }));
  expect(trail.previous(paneOf(win))).toBe(a);
  win = val(closeTab(win, pid, a, ctx));
  trail.observe("w", st(win));
  expect(trail.previous(paneOf(win))).toBeNull();
});

test("换了工作区整份清空：重名的窗格 id 不会带着别处的记录", () => {
  const trail = createTabTrail();
  let { win, pid, a, c } = three();
  win = val(activateTab(win, pid, a));
  trail.observe("w1", st(win));
  win = val(activateTab(win, pid, c));
  trail.observe("w1", st(win));
  expect(trail.previous(paneOf(win))).toBe(a);
  trail.observe("w2", st(win)); // 同样的窗格与标签 id，但是另一个工作区
  expect(trail.previous(paneOf(win))).toBeNull();
});

test("窗格没了记录也跟着去掉", () => {
  const trail = createTabTrail();
  const { win, pid, a } = three();
  trail.observe("w", st(val(activateTab(win, pid, a))));
  trail.observe("w", st(win));
  expect(trail.previous(paneOf(win))).toBe(a);
  trail.observe("w", { list: [], active: 0 });
  expect(trail.previous(paneOf(win))).toBeNull();
});
