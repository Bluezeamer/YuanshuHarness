// 快捷键设置页：按分组列出当前键位、点键位录键（进草稿，保存条保存）、冲突与不合法的键给原因、
// Backquote 之类的物理键显示成字符、取消绑定、恢复默认；固定的按键只读列在最后。
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "../../../api/http";
import { keymapStore } from "../../../app/keys/keymap";
import { clearToasts, ToastHost } from "../../../ui";
import { KeysPage } from "./KeysPage";

const api = vi.hoisted(() => ({
  getKeybindings: vi.fn(),
  putKeybindings: vi.fn(),
}));
vi.mock("../../../api/keybindings", () => api);

beforeEach(() => {
  sessionStorage.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  api.getKeybindings.mockResolvedValue({ bindings: {} });
  api.putKeybindings.mockImplementation(
    async (_t: unknown, bindings: Record<string, string>) => ({ bindings }),
  );
});
afterEach(() => {
  cleanup();
  clearToasts();
  keymapStore.set({});
});

const mount = async () => {
  render(
    <>
      <KeysPage />
      <ToastHost />
    </>,
  );
  await screen.findByText("打开命令面板");
};

/** 某一行的键位按钮（可访问名「动作名：当前键，点击修改」；同一行的「恢复默认」按钮不算） */
const keyButton = (label: string) =>
  screen.getByRole("button", { name: new RegExp(`^${label}：.*点击修改$`) });
const press = (code: string, over: KeyboardEventInit = {}) =>
  fireEvent.keyDown(window, { code, key: code, ...over });
const record = (label: string, code: string, over: KeyboardEventInit = {}) => {
  fireEvent.click(keyButton(label));
  press(code, over);
};
const saveBar = () => screen.queryByRole("button", { name: "保存" });

test("按分组列出动作与当前键位（默认键），固定的按键只读列在最后", async () => {
  await mount();
  for (const g of ["全局", "窗口", "窗格与标签", "固定的按键"])
    expect(screen.getByRole("region", { name: g })).toBeTruthy();
  expect(keyButton("打开命令面板").textContent).toBe("CtrlK");
  expect(keyButton("切到第 N 个窗口").textContent).toBe("Ctrl1…9");
  expect(keyButton("切到当前窗格的第 N 个标签").textContent).toBe("Alt1…9");
  expect(keyButton("回到上一个用过的标签").textContent).toBe("Alt`");
  const fixed = screen.getByRole("region", { name: "固定的按键" });
  expect(within(fixed).getByText("在窗格之间轮转焦点")).toBeTruthy();
  expect(within(fixed).queryAllByRole("button")).toHaveLength(0);
  expect(saveBar()).toBeNull();
});

test("录键：按下新组合进草稿并出现保存条，保存只提交改过的项，并更新当前键位表", async () => {
  await mount();
  record("回到上一个用过的标签", "KeyQ", { altKey: true });
  expect(keyButton("回到上一个用过的标签").textContent).toBe("AltQ");
  fireEvent.click(await screen.findByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(api.putKeybindings).toHaveBeenCalledWith(null, {
      "tab.last": "Alt+KeyQ",
    }),
  );
  await waitFor(() =>
    expect(keymapStore.get()).toEqual({ "tab.last": "Alt+KeyQ" }),
  );
  expect(saveBar()).toBeNull();
});

test("录键时按键就地吃掉；单独按修饰键不算；Esc 取消不改", async () => {
  await mount();
  fireEvent.click(keyButton("打开设置"));
  expect(screen.getByText("按下新的组合键…")).toBeTruthy();
  const seen = vi.fn();
  document.addEventListener("keydown", seen);
  press("ControlLeft", { ctrlKey: true }); // 还在等主键
  expect(screen.getByText("按下新的组合键…")).toBeTruthy();
  const ev = new KeyboardEvent("keydown", {
    code: "Escape",
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(ev);
  expect(ev.defaultPrevented).toBe(true);
  expect(seen).not.toHaveBeenCalled();
  document.removeEventListener("keydown", seen);
  await waitFor(() => expect(screen.queryByText("按下新的组合键…")).toBeNull());
  expect(keyButton("打开设置").textContent).toBe("Ctrl,");
  expect(saveBar()).toBeNull();
});

test("冲突与不合法给原因，不改草稿：被占用、没有修饰键、Ctrl+Alt、数字族要数字键", async () => {
  await mount();
  record("回到上一个用过的标签", "KeyK", { ctrlKey: true });
  expect(await screen.findByText("已被「打开命令面板」使用")).toBeTruthy();
  press("KeyQ", { shiftKey: true });
  expect(await screen.findByText(/要带上 Ctrl/)).toBeTruthy();
  press("KeyQ", { ctrlKey: true, altKey: true });
  expect(await screen.findByText(/AltGr/)).toBeTruthy();
  press("Escape");
  expect(keyButton("回到上一个用过的标签").textContent).toBe("Alt`");

  record("切到第 N 个窗口", "KeyA", { ctrlKey: true });
  expect(await screen.findByText(/要按一个数字键/)).toBeTruthy();
  press("Digit4", { altKey: true }); // 与「切到当前窗格的第 N 个标签」重叠
  expect(
    await screen.findByText("已被「切到当前窗格的第 N 个标签」使用"),
  ).toBeTruthy();
  expect(saveBar()).toBeNull();
});

test("数字族：按修饰键 + 任一数字键，存成数字族", async () => {
  await mount();
  record("切到第 N 个窗口", "Digit5", { ctrlKey: true, shiftKey: true });
  expect(keyButton("切到第 N 个窗口").textContent).toBe("CtrlShift1…9");
  fireEvent.click(await screen.findByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(api.putKeybindings).toHaveBeenCalledWith(null, {
      "window.switch": "Mod+Shift+Digit",
    }),
  );
});

test("Backspace 取消绑定（显示「未设置」，保存成空串）；恢复默认回到默认键且不再提交", async () => {
  await mount();
  record("关闭当前标签", "Backspace");
  expect(keyButton("关闭当前标签").textContent).toBe("未设置");
  fireEvent.click(await screen.findByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(api.putKeybindings).toHaveBeenCalledWith(null, { "tab.close": "" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "关闭当前标签：恢复默认键" }),
  );
  expect(keyButton("关闭当前标签").textContent).toBe("AltW");
  fireEvent.click(await screen.findByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(api.putKeybindings).toHaveBeenLastCalledWith(null, {}),
  );
});

test("改回默认键等于没改；默认键被别的动作占着时「恢复默认」给原因；全部恢复默认", async () => {
  api.getKeybindings.mockResolvedValue({
    bindings: { "palette.open": "Mod+KeyJ", "tab.last": "Mod+KeyK" },
  });
  await mount();
  // 命令面板的默认键 Ctrl+K 现在归「回到上一个用过的标签」
  fireEvent.click(
    screen.getByRole("button", { name: "打开命令面板：恢复默认键" }),
  );
  expect(
    await screen.findByText(
      "默认键已被「回到上一个用过的标签」使用，先改掉那一项",
    ),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "全部恢复默认" }));
  expect(keyButton("打开命令面板").textContent).toBe("CtrlK");
  expect(keyButton("回到上一个用过的标签").textContent).toBe("Alt`");
  expect(screen.getByRole("button", { name: "全部恢复默认" })).toHaveProperty(
    "disabled",
    true,
  );
});

test("读取失败给重试；保存失败草稿保留并提示", async () => {
  api.getKeybindings.mockRejectedValueOnce(new ApiError(500, null));
  render(
    <>
      <KeysPage />
      <ToastHost />
    </>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "重试" }));
  await screen.findByText("打开命令面板");
  api.putKeybindings.mockRejectedValueOnce(
    new ApiError(400, { error: "invalid_keybindings" }),
  );
  record("打开设置", "KeyJ", { ctrlKey: true });
  fireEvent.click(await screen.findByRole("button", { name: "保存" }));
  expect(await screen.findByText(/键位表不合法/)).toBeTruthy();
  expect(keyButton("打开设置").textContent).toBe("CtrlJ");
  expect(saveBar()).toBeTruthy();
});
