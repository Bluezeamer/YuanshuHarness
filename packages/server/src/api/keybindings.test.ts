import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, expect, test } from "vitest";
import { type TestData, testData } from "../../test/support/stub.js";
import { KeybindingsStore } from "../store/keybindings.js";
import { keybindingsApi } from "./keybindings.js";

let data: TestData | undefined;
let app: FastifyInstance | undefined;

async function boot() {
  data = testData();
  app = Fastify({ logger: false });
  await app.register(keybindingsApi, {
    keybindings: new KeybindingsStore(data.db),
  });
  await app.ready();
  return app;
}

afterEach(async () => {
  await app?.close();
  data?.close();
  data = undefined;
  app = undefined;
});

const put = (a: FastifyInstance, body: unknown) =>
  a.inject({
    method: "PUT",
    url: "/api/v1/keybindings",
    payload: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
const get = async (a: FastifyInstance) =>
  (await a.inject({ method: "GET", url: "/api/v1/keybindings" })).json();

test("没人改过：空表；PUT 整份替换，空串（取消绑定）与数字族都收", async () => {
  const a = await boot();
  expect(await get(a)).toEqual({ bindings: {} });
  const bindings = {
    "palette.open": "Mod+KeyK",
    "tab.last": "",
    "window.switch": "Mod+Digit",
    "pane.focus.left": "Alt+ArrowLeft",
    "overview.open": "Mod+Shift+KeyO",
  };
  const res = await put(a, { bindings });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({ bindings });
  expect(await get(a)).toEqual({ bindings });
  // 整份替换：没出现的动作回到默认
  await put(a, { bindings: { "tab.last": "Alt+Backquote" } });
  expect(await get(a)).toEqual({ bindings: { "tab.last": "Alt+Backquote" } });
  // 空表 = 全部恢复默认
  expect((await put(a, { bindings: {} })).statusCode).toBe(200);
  expect(await get(a)).toEqual({ bindings: {} });
});

test("形状不对一律 400 且不落库：id、组合键、数量、非对象", async () => {
  const a = await boot();
  await put(a, { bindings: { "tab.last": "Alt+Backquote" } });
  const many = Object.fromEntries(
    Array.from({ length: 65 }, (_, i) => [`a.k${i}`, "Alt+KeyA"]),
  );
  const bads: unknown[] = [
    null,
    {},
    { bindings: null },
    { bindings: [] },
    { bindings: "x" },
    { bindings: { "Tab.last": "Alt+KeyA" } }, // id 以小写字母开头
    { bindings: { "tab last": "Alt+KeyA" } },
    { bindings: { "tab.last": 5 } },
    { bindings: { "tab.last": "alt+KeyA" } }, // 修饰键写法固定
    { bindings: { "tab.last": "Shift+Alt+KeyA" } }, // 修饰键顺序固定
    { bindings: { "tab.last": "Alt+" } },
    { bindings: { "tab.last": "Alt+Key A" } },
    { bindings: { "tab.last": "Alt+a" } },
    { bindings: many },
  ];
  for (const body of bads) {
    const res = await put(a, body);
    expect(res.statusCode, JSON.stringify(body)?.slice(0, 80)).toBe(400);
    expect(res.json()).toEqual({ error: "invalid_keybindings" });
  }
  expect(await get(a)).toEqual({ bindings: { "tab.last": "Alt+Backquote" } });
});
