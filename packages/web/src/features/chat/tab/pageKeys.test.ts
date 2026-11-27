import { expect, test } from "vitest";
import { type PageKeyEvent, pageScrollDelta } from "./pageKeys";

const key = (k: string, over: Partial<PageKeyEvent> = {}): PageKeyEvent => ({
  key: k,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  isComposing: false,
  ...over,
});
const short = { scrollTop: 0, clientHeight: 60, scrollHeight: 60 };
const stream = { clientHeight: 1000 };

test("输入框放得下时：PageUp 向上、PageDown 向下，各滚 0.9 屏", () => {
  expect(pageScrollDelta(key("PageUp"), short, stream)).toBe(-900);
  expect(pageScrollDelta(key("PageDown"), short, stream)).toBe(900);
});

test("别的键、带修饰键、输入法选词中都不转发", () => {
  expect(pageScrollDelta(key("Home"), short, stream)).toBeNull();
  for (const m of ["ctrlKey", "altKey", "metaKey", "shiftKey"] as const)
    expect(
      pageScrollDelta(key("PageUp", { [m]: true }), short, stream),
    ).toBeNull();
  expect(
    pageScrollDelta(key("PageDown", { isComposing: true }), short, stream),
  ).toBeNull();
});

test("输入框内容超过一屏：自己没滚到头 / 尾时放行给它，到了才转发", () => {
  const long = (scrollTop: number) => ({
    scrollTop,
    clientHeight: 100,
    scrollHeight: 300,
  });
  expect(pageScrollDelta(key("PageUp"), long(100), stream)).toBeNull();
  expect(pageScrollDelta(key("PageUp"), long(0), stream)).toBe(-900);
  expect(pageScrollDelta(key("PageDown"), long(100), stream)).toBeNull();
  expect(pageScrollDelta(key("PageDown"), long(200), stream)).toBe(900);
});
