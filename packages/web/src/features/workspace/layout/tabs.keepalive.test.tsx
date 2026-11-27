import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, expect, test } from "vitest";
import { LayoutProvider } from "../layoutContext";
import type { LayoutDoc } from "../model/layoutDoc";
import type { Tab } from "../model/types";
import { createLayoutStore } from "../store/layoutStore";
import { getTabDef, registerTab } from "../tabs/registry";
import { TerminalGuardProvider } from "../tabs/terminal/wiring";
import { L2View } from "./L2View";

afterEach(cleanup);

// 保活的类型（canvas、app）切走只是藏起来，组件实例与里面的状态原样还在；
// 别的类型（files 等）切走就卸载，切回是新实例。
let mounts = 0;
function Probe({ tid, active }: { tid: string; active: boolean }) {
  const n = useRef<number | null>(null);
  if (n.current === null) n.current = ++mounts;
  const [text, setText] = useState("");
  return (
    <div
      data-testid={`probe-${tid}`}
      data-instance={n.current}
      data-active={active}
    >
      <input
        aria-label={`输入 ${tid}`}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
    </div>
  );
}

const doc = (tabs: Tab[]): LayoutDoc => ({
  version: 4,
  windows: {
    list: [
      {
        id: "w1",
        focus: "p1",
        root: { pid: "p1", host: "server", tabs, active: tabs[0]?.id ?? "" },
      },
    ],
    active: 0,
  },
});

async function mountDoc(d: LayoutDoc) {
  registerTab("canvas", {
    ...getTabDef("canvas"),
    render: ({ tab, active }) => <Probe tid={tab.id} active={active} />,
  });
  registerTab("files", {
    ...getTabDef("files"),
    render: ({ tab, active }) => <Probe tid={tab.id} active={active} />,
  });
  const store = createLayoutStore({
    api: {
      get: async () => ({ ok: true, data: { revision: 0, document: d } }),
      put: async (_id, rev) => ({ ok: true, revision: rev + 1 }),
    },
    debounceMs: 10_000,
    notify: () => {},
  });
  render(
    <LayoutProvider
      store={store}
      workspaceId="ws1"
      directories={[{ host: "server", path: "/w" }]}
      sessions={[
        { id: "a", updatedAt: "2026-01-01T00:00:00.000Z", archived: false },
      ]}
      hosts={[{ id: "server", name: "Server" }]}
    >
      <TerminalGuardProvider>
        <L2View />
      </TerminalGuardProvider>
    </LayoutProvider>,
  );
  await act(async () => {
    await store.setWorkspace("ws1");
  });
  return store;
}

const pick = async (tid: string) => {
  const tab = document.querySelector<HTMLElement>(
    `.ws-pn-tab[data-tid="${tid}"] [role="tab"]`,
  );
  expect(tab).toBeTruthy();
  await act(async () => {
    fireEvent.click(tab as HTMLElement);
  });
};
const probe = (tid: string) => screen.queryByTestId(`probe-${tid}`);
const body = (tid: string) =>
  document.querySelector<HTMLElement>(`.ws-tabbody[data-tid="${tid}"]`);

const TABS: Tab[] = [
  { id: "t1", type: "canvas", host: "server", path: "/w" },
  { id: "t2", type: "files", host: "server", path: "/w" },
];

test("画布标签切走只藏起来：实例与输入框里的字都在，当前标签的 active 为 false", async () => {
  await mountDoc(doc(TABS));
  await pick("t1");
  fireEvent.change(screen.getByLabelText("输入 t1"), {
    target: { value: "写到一半" },
  });
  const instance = probe("t1")?.dataset.instance;

  await pick("t2");
  expect(probe("t1")).not.toBeNull();
  expect(body("t1")?.hidden).toBe(true);
  expect(probe("t1")?.dataset.active).toBe("false");
  expect(body("t2")?.hidden).toBe(false);

  await pick("t1");
  expect(body("t1")?.hidden).toBe(false);
  expect(probe("t1")?.dataset.active).toBe("true");
  expect(probe("t1")?.dataset.instance).toBe(instance);
  expect(screen.getByLabelText("输入 t1")).toHaveProperty("value", "写到一半");
});

// 文件标签排第一、是初始的当前标签：画布还没去过
const FILES_FIRST: Tab[] = [TABS[1] as Tab, TABS[0] as Tab];

test("没去过的画布标签不挂载；文件标签这类非保活的切走就卸载", async () => {
  await mountDoc(doc(FILES_FIRST));
  expect(probe("t1")).toBeNull();
  const first = probe("t2")?.dataset.instance;
  await pick("t1");
  expect(probe("t2")).toBeNull();
  await pick("t2");
  expect(probe("t2")?.dataset.instance).not.toBe(first);
});

test("关掉保活标签后它从窗格里消失，不留藏着的实例", async () => {
  const store = await mountDoc(doc(FILES_FIRST));
  await pick("t1");
  await pick("t2");
  expect(probe("t1")).not.toBeNull();
  await act(async () => {
    store.closeTab("p1", "t1");
  });
  expect(probe("t1")).toBeNull();
  expect(body("t1")).toBeNull();
});
