// 笔记没保存的正文与显示方式（渲染 / 源码）：窗格被重挂载（拆分窗格、切窗口、刷新）后不丢；
// 「在别处被改动」只在磁盘相对开始编辑时的版本真的变了才出现。
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { flushLocal } from "../../../../app/localState";
import {
  FakeWS,
  frame,
  installChatApi,
  msgs,
  snapshot,
} from "../../../../test/chatFakes";
import { clearToasts } from "../../../../ui";
import { ChatContext } from "../../../chat/context";
import { ChatHub } from "../../../chat/store/hub";
import { LIVE_MAX } from "../../../markdown/liveLimit";
import { BarSlotsProvider } from "../preview/BarSlots";
import { dropFileDraft } from "../preview/fileDraft";
import { NoteView } from "./NoteView";

const FILE = "/p/.canvas/a.md";
const disk = { text: "# 笔记\n\n原来的正文\n", mtimeMs: 1, sha256: "sha-0" };
const put = (text: string, sha: string) =>
  Object.assign(disk, { text, sha256: sha });

vi.mock("../../../../api/canvas", async (orig) => ({
  ...(await orig<object>()),
  readCard: async () => ({ ok: true, data: { ...disk } }),
  saveCard: async (
    _t: string,
    _env: string,
    _dir: string,
    _path: string,
    body: string,
  ) => {
    put(body, `sha-${body.length}`);
    return { ok: true, data: { mtimeMs: 2, sha256: disk.sha256 } };
  },
}));

beforeEach(() => {
  FakeWS.all = [];
  vi.stubGlobal("WebSocket", FakeWS);
  put("# 笔记\n\n原来的正文\n", "sha-0");
  flushLocal();
  dropFileDraft("local", FILE);
});
afterEach(() => {
  cleanup();
  clearToasts();
  vi.unstubAllGlobals();
});

function Host({
  initialMode,
  onMode,
  hub,
}: {
  initialMode?: "rendered" | "source";
  onMode?: (m: "rendered" | "source") => void;
  hub: ChatHub;
}) {
  const [tail, setTail] = useState<HTMLElement | null>(null);
  return (
    <ChatContext.Provider value={hub}>
      <div ref={setTail} />
      <BarSlotsProvider value={{ lead: null, tail }}>
        <NoteView
          env="local"
          dir="/p"
          hostLabel="Server"
          path="a.md"
          sessionId="s1"
          {...(initialMode ? { initialMode } : {})}
          {...(onMode ? { onMode } : {})}
          onDirtyChange={() => {}}
          onWikilink={() => {}}
          saveRef={{ current: null }}
        />
      </BarSlotsProvider>
    </ChatContext.Provider>
  );
}

function setup() {
  const history = msgs(0, 2);
  installChatApi(history);
  const hub = new ChatHub({ token: () => "tok", onUnauthorized: () => {} });
  hub.acquire("s1");
  const ws = FakeWS.last;
  ws.serve(snapshot(1, history));
  return { hub, ws };
}

const changed = (ws: FakeWS, seq: number) =>
  act(async () => {
    ws.serve(frame(seq, "fs.changed", { env: "local", paths: [FILE] }));
  });

/** 等编辑器出来并往开头敲一个字 */
async function typeIn(container: HTMLElement, insert: string) {
  await waitFor(() =>
    expect(container.querySelector(".cm-content")).toBeTruthy(),
  );
  const { EditorView } = await import("@codemirror/view");
  const view = EditorView.findFromDOM(
    container.querySelector(".cm-editor") as HTMLElement,
  );
  await act(async () => {
    view?.dispatch({ changes: { from: 0, insert } });
  });
  await waitFor(() => expect(screen.getByText("未保存")).toBeTruthy());
}
const editorText = (c: HTMLElement) =>
  c.querySelector(".cm-content")?.textContent ?? "";

test("没保存的正文在重挂载后恢复，仍标「未保存」", async () => {
  const { hub } = setup();
  const first = render(<Host initialMode="source" hub={hub} />);
  await typeIn(first.container, "改");
  flushLocal();
  first.unmount();

  const second = render(<Host hub={hub} />);
  await waitFor(() =>
    expect(editorText(second.container)).toContain("改# 笔记"),
  );
  expect(screen.getByText("未保存")).toBeTruthy();
  hub.release("s1");
});

test("保存之后草稿作废：磁盘后来又被改过，重挂载也不会把旧草稿翻出来", async () => {
  const { hub } = setup();
  const first = render(<Host initialMode="source" hub={hub} />);
  await typeIn(first.container, "改");
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByText("未保存")).toBeNull());
  put("# 笔记\n\n别人后来改的正文\n", "sha-9");
  flushLocal();
  first.unmount();

  const second = render(<Host initialMode="source" hub={hub} />);
  await waitFor(() =>
    expect(editorText(second.container)).toContain("别人后来改的正文"),
  );
  expect(screen.queryByText("未保存")).toBeNull();
  hub.release("s1");
});

test("编辑中收到变更：磁盘内容没变不提示，真的变了才提示", async () => {
  const { hub, ws } = setup();
  const { container } = render(<Host initialMode="source" hub={hub} />);
  await typeIn(container, "改");
  const notice = () => screen.queryByText(/这篇笔记在别处被改动了/);

  await changed(ws, 2);
  await act(async () => {});
  expect(notice()).toBeNull();

  put("# 笔记\n\n别处改的正文\n", "sha-1");
  await changed(ws, 3);
  await waitFor(() => expect(notice()).toBeTruthy());
  hub.release("s1");
});

test("初始模式生效，切换时报给上层", async () => {
  const { hub } = setup();
  const seen: string[] = [];
  const { container } = render(
    <Host initialMode="source" onMode={(m) => seen.push(m)} hub={hub} />,
  );
  await waitFor(() =>
    expect(container.querySelector(".cm-content")).toBeTruthy(),
  );
  fireEvent.click(screen.getByRole("radio", { name: "渲染" }));
  expect(seen).toEqual(["rendered"]);
  hub.release("s1");
});

test("太长的笔记（超过 LIVE_MAX）：只给源码，工具条说明原因，没有渲染态的切换", async () => {
  put(`# 大笔记\n${"字".repeat(LIVE_MAX)}\n`, "sha-big");
  const { hub } = setup();
  const { container } = render(<Host hub={hub} />);
  await waitFor(() => expect(editorText(container)).toContain("# 大笔记"));
  expect(container.querySelector(".cm-live")).toBeNull();
  expect(screen.queryByRole("radio", { name: "渲染" })).toBeNull();
  expect(screen.getByText("仅源码（文件较大）")).toBeTruthy();
  hub.release("s1");
});
