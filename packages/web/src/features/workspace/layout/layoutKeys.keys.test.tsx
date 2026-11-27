import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useDismissLayer } from "../../../ui/overlay";
import { findPane } from "../model/l2";
import { TabFocusProvider, useTabFocus } from "../tabs/tabFocus";
import { mount, panesIn, tabsIn } from "./harness";

afterEach(cleanup);

// 默认窗口里是三个窗格（对话、server、gpu）；jsdom 没有布局，桩成从左到右三列
async function threePanes(keys?: boolean) {
  const m = await mount(undefined, undefined, undefined, keys);
  const [a, b, c] = panesIn();
  [a, b, c].forEach((el, i) => {
    const box = { left: i * 305, top: 0, right: i * 305 + 300, bottom: 700 };
    (el as HTMLElement).getBoundingClientRect = () => box as DOMRect;
  });
  const pid = (el: Element | undefined) => (el as HTMLElement).dataset.pid;
  return {
    ...m,
    first: a as HTMLElement,
    second: b as HTMLElement,
    third: c as HTMLElement,
    pids: [pid(a), pid(b), pid(c)],
  };
}

const press = (
  code: string,
  over: KeyboardEventInit = {},
  el: Element | Window = window,
) => {
  const ev = new KeyboardEvent("keydown", {
    code,
    altKey: true,
    bubbles: true,
    cancelable: true,
    ...over,
  });
  act(() => void el.dispatchEvent(ev));
  return ev;
};
const focused = (m: {
  store: {
    getState(): {
      doc: { windows: { list: { focus: string }[]; active: number } };
    };
  };
}) => {
  const { list, active } = m.store.getState().doc.windows;
  return list[active]?.focus;
};

test("Alt+方向键：焦点窗格换到那一侧最近的窗格，到头了不动", async () => {
  const m = await threePanes();
  expect(focused(m)).toBe(m.pids[0]);
  const ev = press("ArrowRight");
  expect(ev.defaultPrevented).toBe(true);
  expect(focused(m)).toBe(m.pids[1]);
  press("ArrowRight");
  expect(focused(m)).toBe(m.pids[2]);
  press("ArrowRight"); // 已在最右
  expect(focused(m)).toBe(m.pids[2]);
  press("ArrowLeft");
  expect(focused(m)).toBe(m.pids[1]);
  press("ArrowUp"); // 上下没有窗格
  expect(focused(m)).toBe(m.pids[1]);
});

test("Alt+W：关掉焦点窗格的当前标签", async () => {
  const m = await threePanes();
  press("ArrowRight");
  const tabs = () => tabsIn(m.second).length;
  const before = tabs();
  expect(before).toBeGreaterThan(0);
  press("KeyW");
  await act(async () => {});
  expect(tabs()).toBe(before - 1); // 窗格里最后一个标签关掉时窗格也没了，这时 tabs() 是 0
});

test("Alt+W 按住不放（repeat）只算一次，后面的被吞掉但不关第二个", async () => {
  await threePanes();
  const before = panesIn().length;
  const ev = press("KeyW", { repeat: true });
  expect(ev.defaultPrevented).toBe(true);
  await act(async () => {});
  expect(panesIn().length).toBe(before);
});

test("Alt+1…6：切到第 N 个窗口；不存在的窗口给提示", async () => {
  const m = await threePanes();
  act(() => void m.store.addWindow());
  expect(m.store.getState().doc.windows.active).toBe(1);
  press("Digit1");
  expect(m.store.getState().doc.windows.active).toBe(0);
  press("Digit2");
  expect(m.store.getState().doc.windows.active).toBe(1);
  press("Digit3");
  expect(m.store.getState().doc.windows.active).toBe(1);
  expect(m.notes.at(-1)?.[0]).toContain("窗口 3 不存在");
});

test("焦点在窗格里的控件上（终端、输入框）也生效：捕获阶段拦下，不再传给里面的元素", async () => {
  const m = await threePanes();
  const inner = document.createElement("div");
  m.third.append(inner);
  const seen = vi.fn();
  inner.addEventListener("keydown", seen);
  press("ArrowRight", {}, m.first);
  expect(focused(m)).toBe(m.pids[1]);
  press("KeyW", {}, inner);
  expect(seen).not.toHaveBeenCalled();
  // 不是我们的键照常传过去
  press("KeyQ", {}, inner);
  expect(seen).toHaveBeenCalledTimes(1);
});

test("CodeMirror 里的 Alt+方向键也聚焦窗格（键盘焦点会被送进编辑器，不能出不来），不再传给编辑器", async () => {
  const m = await threePanes();
  const cm = document.createElement("div");
  cm.className = "cm-editor";
  const line = document.createElement("div");
  cm.append(line);
  m.first.append(cm);
  const seen = vi.fn();
  line.addEventListener("keydown", seen);
  const arrow = press("ArrowRight", {}, line);
  expect(arrow.defaultPrevented).toBe(true);
  expect(seen).not.toHaveBeenCalled();
  expect(focused(m)).toBe(m.pids[1]);
});

// 窗格被键盘聚焦后：当前标签登记了输入焦点就落在那里；没登记或聚焦不上，落在页签按钮上
const nextFrame = () =>
  act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
const activeTabOf = (
  m: Awaited<ReturnType<typeof threePanes>>,
  pid: string,
) => {
  const { list, active } = m.store.getState().doc.windows;
  return findPane(list[active] as never, pid)?.active as string;
};
function Target({ id, focus }: { id: string; focus: () => boolean }) {
  const Probe = () => {
    useTabFocus(focus);
    return null;
  };
  return (
    <TabFocusProvider value={id}>
      <Probe />
    </TabFocusProvider>
  );
}

test("Alt+方向键聚焦窗格后：目标标签登记了输入焦点，光标落在那里，不去碰页签按钮", async () => {
  const m = await threePanes();
  const input = document.createElement("input");
  document.body.append(input);
  const focus = vi.fn(() => {
    input.focus();
    return true;
  });
  render(<Target id={activeTabOf(m, m.pids[1] as string)} focus={focus} />);
  press("ArrowRight", {}, m.first);
  await nextFrame();
  expect(focus).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(input);
  input.remove();
});

test("目标标签没登记、或登记的聚焦不上：落在窗格当前标签的页签按钮上", async () => {
  const m = await threePanes();
  press("ArrowRight", {}, m.first);
  await nextFrame();
  const tab = m.second.querySelector('[role="tab"][aria-selected="true"]');
  expect(document.activeElement).toBe(tab);

  const refuse = vi.fn(() => false);
  render(<Target id={activeTabOf(m, m.pids[2] as string)} focus={refuse} />);
  press("ArrowRight", {}, m.second);
  await nextFrame();
  expect(refuse).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(
    m.third.querySelector('[role="tab"][aria-selected="true"]'),
  );
});

test("F6 切窗格与方向键聚焦是同一套落点", async () => {
  const m = await threePanes();
  const focus = vi.fn(() => true);
  render(<Target id={activeTabOf(m, m.pids[1] as string)} focus={focus} />);
  const tab = m.first.querySelector('[role="tab"]') as HTMLElement;
  tab.focus();
  act(() => {
    tab.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "F6",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await nextFrame();
  expect(focused(m)).toBe(m.pids[1]);
  expect(focus).toHaveBeenCalledTimes(1);
});

test("有弹窗 / 菜单开着时不响应；keys 为假（设置页盖在上面）时也不响应", async () => {
  const m = await threePanes();
  const Layer = () => {
    useDismissLayer(true, () => {});
    return null;
  };
  const layer = render(<Layer />);
  const startFocus = focused(m);
  expect(press("ArrowRight").defaultPrevented).toBe(false);
  expect(focused(m)).toBe(startFocus);
  layer.unmount();
  expect(press("ArrowRight").defaultPrevented).toBe(true);
  cleanup();

  const off = await threePanes(false);
  const offFocus = focused(off);
  expect(press("ArrowRight").defaultPrevented).toBe(false);
  expect(focused(off)).toBe(offFocus);
});
