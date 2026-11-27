// static 应用的托管：路径映射、缓存与条件请求、范围、越界与符号链接、门禁与内嵌头。

import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { createStaticHandlers, frameAncestors } from "./static-handler.js";

let dir: string;
let server: http.Server;
let base: string;
let allowed = true;
let output = "public";

beforeEach(async () => {
  dir = makeTmpDir("yuanshu-static-app-");
  mkdirSync(path.join(dir, "public", "sub"), { recursive: true });
  mkdirSync(path.join(dir, "data"));
  writeFileSync(path.join(dir, "APP.md"), "secret");
  writeFileSync(path.join(dir, "public", "index.html"), "<h1>home</h1>");
  writeFileSync(path.join(dir, "public", "sub", "index.html"), "sub");
  writeFileSync(path.join(dir, "public", "a.json"), '{"a":1}');
  writeFileSync(path.join(dir, "public", "中文.txt"), "你好");
  writeFileSync(path.join(dir, "data", "feed.json"), '{"items":[]}');
  allowed = true;
  output = "public";
  const h = createStaticHandlers({
    dir,
    output: () => output,
    authorize: () => allowed,
  });
  server = http.createServer(h.request);
  server.on("upgrade", h.upgrade);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
});

const get = (p: string, init: RequestInit = {}) =>
  fetch(`${base}${p}`, { redirect: "manual", ...init });

test("根路径给 public/index.html；其余按 public/ 映射；/data/ 映射到 data/", async () => {
  const home = await get("/");
  expect(home.status).toBe(200);
  expect(await home.text()).toBe("<h1>home</h1>");
  expect(home.headers.get("content-type")).toContain("text/html");
  expect(await (await get("/a.json")).json()).toEqual({ a: 1 });
  expect(await (await get("/data/feed.json")).json()).toEqual({ items: [] });
  expect(await (await get("/%E4%B8%AD%E6%96%87.txt")).text()).toBe("你好");
  expect((await get("/nope.html")).status).toBe(404);
  expect((await get("/data/nope.json")).status).toBe(404);
});

test("output 换成 dist 就从 dist/ 托管（每个请求现取）；/data/ 照旧", async () => {
  mkdirSync(path.join(dir, "dist"), { recursive: true });
  writeFileSync(path.join(dir, "dist", "index.html"), "<h1>dist</h1>");
  output = "dist";
  expect(await (await get("/")).text()).toBe("<h1>dist</h1>");
  // public/ 就没在托管了
  expect((await get("/a.json")).status).toBe(404);
  expect(await (await get("/data/feed.json")).json()).toEqual({ items: [] });
});

test("目录要带斜杠：没带就 301 过去，带了给目录下的 index.html；不做单页应用回落", async () => {
  const r = await get("/sub?x=1");
  expect(r.status).toBe(301);
  expect(r.headers.get("location")).toBe("/sub/?x=1");
  expect(await (await get("/sub/")).text()).toBe("sub");
  expect((await get("/deep/link/route")).status).toBe(404);
});

test("no-cache 加 ETag / Last-Modified；If-None-Match 与 If-Modified-Since 命中回 304", async () => {
  const first = await get("/a.json");
  expect(first.headers.get("cache-control")).toBe("no-cache");
  const etag = first.headers.get("etag") as string;
  const modified = first.headers.get("last-modified") as string;
  expect(
    (await get("/a.json", { headers: { "If-None-Match": etag } })).status,
  ).toBe(304);
  expect(
    (await get("/a.json", { headers: { "If-None-Match": 'W/"x"' } })).status,
  ).toBe(200);
  expect(
    (await get("/a.json", { headers: { "If-Modified-Since": modified } }))
      .status,
  ).toBe(304);
  // 带了 If-None-Match 就不看 If-Modified-Since
  expect(
    (
      await get("/a.json", {
        headers: { "If-None-Match": 'W/"x"', "If-Modified-Since": modified },
      })
    ).status,
  ).toBe(200);
  // 文件改了（大小与时间都变）：旧 ETag 不再命中
  writeFileSync(path.join(dir, "public", "a.json"), '{"a":22}');
  utimesSync(
    path.join(dir, "public", "a.json"),
    new Date(),
    new Date(Date.now() + 5000),
  );
  expect(
    (await get("/a.json", { headers: { "If-None-Match": etag } })).status,
  ).toBe(200);
});

test("Range 单段：206 与 Content-Range；不合法的范围回整文件", async () => {
  const r = await get("/a.json", { headers: { Range: "bytes=1-3" } });
  expect(r.status).toBe(206);
  expect(r.headers.get("content-range")).toBe("bytes 1-3/7");
  expect(await r.text()).toBe('"a"');
  const tail = await get("/a.json", { headers: { Range: "bytes=-2" } });
  expect(await tail.text()).toBe("1}");
  expect(
    (await get("/a.json", { headers: { Range: "bytes=50-60" } })).status,
  ).toBe(200);
});

test("HEAD 不带体；其他方法 405；WebSocket 升级被拒", async () => {
  const head = await get("/a.json", { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe("7");
  expect(await head.text()).toBe("");
  const post = await get("/a.json", { method: "POST" });
  expect(post.status).toBe(405);
  expect(post.headers.get("allow")).toBe("GET, HEAD");
  const status = await new Promise<number>((done) => {
    const req = http.request(`${base}/`, {
      headers: { Connection: "Upgrade", Upgrade: "websocket" },
    });
    req.on("upgrade", () => done(101));
    req.on("response", (res) => done(res.statusCode ?? 0));
    req.on("error", () => done(0));
    req.end();
  });
  expect(status).not.toBe(101);
});

// fetch 会在客户端把 /../ 归一化掉，要测服务端的归一化得发原始路径
const raw = (p: string) =>
  new Promise<number>((done) => {
    http
      .get(`${base}${p}`, (res) => {
        res.resume();
        done(res.statusCode ?? 0);
      })
      .on("error", () => done(0));
  });

test("越界：.. 归一化、编码的 ..、指到范围外的符号链接都当不存在；APP.md 与 src 不可达", async () => {
  writeFileSync(path.join(dir, "public", "plain.txt"), "ok");
  symlinkSync(path.join(dir, "APP.md"), path.join(dir, "public", "link.md"));
  symlinkSync(dir, path.join(dir, "public", "up"));
  expect(await raw("/plain.txt")).toBe(200);
  expect(await raw("/../APP.md")).toBe(404);
  expect(await raw("/%2e%2e/APP.md")).toBe(404);
  expect(await raw("/sub/../../APP.md")).toBe(404);
  expect(await raw("/data/../APP.md")).toBe(404);
  expect(await raw("/link.md")).toBe(404);
  expect(await raw("/up/APP.md")).toBe(404);
  expect(await raw("/a%00.json")).toBe(400);
  expect(await raw("/%E0%A4%A")).toBe(400);
});

test("没有有效令牌回 401，不读文件", async () => {
  allowed = false;
  const r = await get("/a.json");
  expect(r.status).toBe(401);
  expect(await r.text()).toContain("需要登录");
});

test("内嵌头只放行访问 Server 用的同一个主机名；Host 奇怪就谁都不能嵌", async () => {
  const r = await get("/");
  expect(r.headers.get("content-security-policy")).toBe(
    "frame-ancestors http://127.0.0.1:* https://127.0.0.1:*",
  );
  expect(r.headers.get("x-frame-options")).toBeNull();
  expect(frameAncestors("box.local:24100")).toBe(
    "frame-ancestors http://box.local:* https://box.local:*",
  );
  expect(frameAncestors("[::1]:24100")).toBe(
    "frame-ancestors http://[::1]:* https://[::1]:*",
  );
  expect(frameAncestors("a b; script-src *")).toBe("frame-ancestors 'none'");
  expect(frameAncestors(undefined)).toBe("frame-ancestors 'none'");
});
