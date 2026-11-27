import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { focusTabInput, TabFocusProvider, useTabFocus } from "./tabFocus";

afterEach(cleanup);

function Probe({ focus }: { focus: () => boolean }) {
  useTabFocus(focus);
  return null;
}

test("标签挂载期间登记的输入焦点可被调用，卸载后没了；返回值原样交回", () => {
  const focus = vi.fn(() => true);
  expect(focusTabInput("t1")).toBe(false);
  const { unmount } = render(
    <TabFocusProvider value="t1">
      <Probe focus={focus} />
    </TabFocusProvider>,
  );
  expect(focusTabInput("t1")).toBe(true);
  expect(focus).toHaveBeenCalledTimes(1);
  expect(focusTabInput("t2")).toBe(false); // 别的标签不受影响
  unmount();
  expect(focusTabInput("t1")).toBe(false);
});

test("聚焦不上（返回 false）原样交回；调用的总是最新一次渲染的回调", () => {
  const first = vi.fn(() => false);
  const second = vi.fn(() => true);
  const view = (f: () => boolean) => (
    <TabFocusProvider value="t1">
      <Probe focus={f} />
    </TabFocusProvider>
  );
  const { rerender } = render(view(first));
  expect(focusTabInput("t1")).toBe(false);
  rerender(view(second));
  expect(focusTabInput("t1")).toBe(true);
  expect(second).toHaveBeenCalledTimes(1);
  expect(first).toHaveBeenCalledTimes(1);
});

test("不在标签里（没有 TabBody 提供标签 id）什么也不登记", () => {
  render(<Probe focus={() => true} />);
  expect(focusTabInput("t1")).toBe(false);
});
