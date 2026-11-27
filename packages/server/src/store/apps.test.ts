import { afterEach, beforeEach, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import type { AppRecord } from "../apps/types.js";
import { AppStore } from "./apps.js";
import { type Db, openDatabase } from "./db.js";

let db: Db;
let store: AppStore;

beforeEach(() => {
  db = openDatabase(makeTmpDir("yuanshu-apps-store-"));
  store = new AppStore(db);
});
afterEach(() => db.close());

const app = (name: string, localPort: number): AppRecord => ({
  name,
  kind: "static",
  localPort,
  enabled: true,
  origin: { by: "agent", sessionId: "s1" },
  createdAt: "2026-11-22T00:00:00.000Z",
});

test("登记、读回、按名字排序、删除", () => {
  store.insert(app("b-app", 24101));
  store.insert(app("a-app", 24100));
  expect(store.list().map((a) => a.name)).toEqual(["a-app", "b-app"]);
  expect(store.get("a-app")).toEqual(app("a-app", 24100));
  expect(store.get("nope")).toBeUndefined();
  expect(store.remove("a-app")).toBe(true);
  expect(store.remove("a-app")).toBe(false);
  expect(store.list()).toHaveLength(1);
});

test("名字与转发端口各自唯一", () => {
  store.insert(app("a", 24100));
  expect(() => store.insert(app("a", 24101))).toThrow();
  expect(() => store.insert(app("b", 24100))).toThrow();
  expect(store.ports()).toEqual([24100]);
});

test("启用开关", () => {
  store.insert({ ...app("p", 24100), kind: "dynamic" });
  store.setEnabled("p", false);
  expect(store.get("p")?.enabled).toBe(false);
  store.setEnabled("p", true);
  expect(store.get("p")?.enabled).toBe(true);
});
