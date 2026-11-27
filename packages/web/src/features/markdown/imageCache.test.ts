import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  dropImage,
  type FetchedImage,
  holdImage,
  imageKey,
  loadImage,
  peekImage,
} from "./imageCache";

let seq = 0;
const created = vi.spyOn(URL, "createObjectURL");
const revoked = vi.spyOn(URL, "revokeObjectURL");
beforeEach(() => {
  seq = 0;
  created.mockImplementation(() => `blob:${++seq}`);
  revoked.mockClear();
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => vi.useRealTimers());

// 体积只关心 size：不真造大 Blob
const img = (sig: string, size = 10): FetchedImage => ({
  blob: { size } as Blob,
  name: "a.png",
  sig,
});

test("同一个键同时只取一次，取回后同步能 peek 到；新鲜期内不再取", async () => {
  const fetcher = vi.fn(async () => img("v1"));
  const [a, b] = await Promise.all([
    loadImage("k", fetcher),
    loadImage("k", fetcher),
  ]);
  expect(a).toBe(b);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(peekImage("k")).toBe(a);
  await loadImage("k", fetcher);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("过了新鲜期：把旧版本标记交给 fetcher；回 null 就继续用同一份，回新图才换（旧 URL 没人用就回收）", async () => {
  const first = await loadImage("k", async () => img("v1"));
  vi.setSystemTime(Date.now() + 60_000);
  const same = vi.fn(async (_prior: string | undefined) => null);
  expect(await loadImage("k", same)).toBe(first);
  expect(same).toHaveBeenCalledWith("v1");
  expect(revoked).not.toHaveBeenCalled();

  vi.setSystemTime(Date.now() + 60_000);
  const next = await loadImage("k", async () => img("v2"));
  expect(next).not.toBe(first);
  expect(next.url).not.toBe(first.url);
  expect(revoked).toHaveBeenCalledWith(first.url);
  expect(peekImage("k")).toBe(next);
});

test("被新版取代时还有人在显示旧的：等那个人放手才回收旧 URL", async () => {
  const first = await loadImage("k", async () => img("v1"));
  holdImage(first);
  vi.setSystemTime(Date.now() + 60_000);
  await loadImage("k", async () => img("v2"));
  expect(revoked).not.toHaveBeenCalled();
  dropImage(first);
  expect(revoked).toHaveBeenCalledWith(first.url);
});

test("总量超过上限：淘汰最久没用的；有人在显示的不淘汰", async () => {
  const MB = 1024 * 1024;
  const a = await loadImage("a", async () => img("a", 40 * MB));
  holdImage(a);
  const b = await loadImage("b", async () => img("b", 40 * MB));
  await loadImage("c", async () => img("c", 40 * MB));
  // a 在用，跳过；b 最久没用，被淘汰
  expect(peekImage("a")).toBe(a);
  expect(peekImage("b")).toBeUndefined();
  expect(revoked).toHaveBeenCalledWith(b.url);
  expect(peekImage("c")).toBeDefined();
});

test("取失败不进缓存：下一次重新取", async () => {
  await expect(
    loadImage("k", async () => {
      throw new Error("x");
    }),
  ).rejects.toThrow("x");
  const fetcher = vi.fn(async () => img("v1"));
  await loadImage("k", fetcher);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("键由会话、相对谁、地址三者决定", () => {
  const base = { kind: "file", env: "h", dir: "/d" };
  expect(imageKey("a.png", "s1", base)).not.toBe(imageKey("a.png", "s2", base));
  expect(imageKey("a.png", "s1", base)).not.toBe(imageKey("b.png", "s1", base));
  expect(imageKey("a.png", "s1", base)).toBe(
    imageKey("a.png", "s1", { ...base }),
  );
});
