// 应用接口：详情带自述与挂着的任务、删除要先说怎么处理挂着的任务、历史与回退、授权、static 应用没有启停。业务规则在 apps/service.test.ts。
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, test } from "vitest";
import { serviceKit } from "../../test/support/task-service.js";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { AppService } from "../apps/service.js";
import { LocalEnv } from "../env/local.js";
import { parseNewTask } from "../schedule/input.js";
import { GitRunner } from "../skills/git-fetch.js";
import { AppStore } from "../store/apps.js";
import { openDatabase } from "../store/db.js";
import { appsApi } from "./apps.js";

let app: FastifyInstance;
let apps: AppService;
let kit: ReturnType<typeof serviceKit>;
let granted: [string, string][];

const md = `---\nname: tech\ndescription: News page\n---\n\n# tech\n`;

beforeEach(async () => {
  const home = makeTmpDir("yuanshu-apps-api-home-");
  const draft = makeTmpDir("yuanshu-apps-api-draft-");
  mkdirSync(path.join(draft, "public"), { recursive: true });
  writeFileSync(path.join(draft, "APP.md"), md);
  writeFileSync(path.join(draft, "app.yaml"), "type: static\n");
  writeFileSync(path.join(draft, ".gitignore"), "");
  writeFileSync(path.join(draft, "public", "index.html"), "<h1>tech</h1>");
  apps = new AppService({
    store: new AppStore(openDatabase(makeTmpDir("yuanshu-apps-api-"))),
    home,
    local: new LocalEnv(),
    // 接口测试不需要真端口
    listen: async (port) => ({ port, close: async () => {} }),
    range: { from: 40000, to: 40009 },
    reserved: () => [],
    serverPort: () => null,
    authorize: () => true,
    commitDelayMs: 30,
  });
  await apps.register({ env: new LocalEnv(), path: draft }, { by: "user" });
  kit = serviceKit();
  granted = [];
  app = Fastify();
  appsApi(app, {
    apps,
    tasks: kit.service,
    grantApp: (sessionId, name) => {
      if (sessionId === "gone") return false;
      granted.push([sessionId, name]);
      return true;
    },
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  await apps.stop();
});

const call = (
  method: "GET" | "POST" | "DELETE",
  url: string,
  payload?: unknown,
) =>
  app.inject({
    method,
    url,
    ...(payload === undefined ? {} : { payload: payload as never }),
  });

const attach = () =>
  kit.service.create(
    parseNewTask({
      kind: "script",
      name: "refresh",
      schedule: { cron: "0 3 * * *", timezone: "UTC" },
      spec: { host: "local", command: "echo hi" },
      app: "tech",
    }),
    { by: "user" },
  );

test("列表与详情：详情带 APP.md 全文与挂着的任务；不存在 404", async () => {
  attach();
  const list = (await call("GET", "/api/v1/apps")).json();
  expect(list.apps).toHaveLength(1);
  expect(list.apps[0]).toMatchObject({ name: "tech", kind: "static" });
  const one = (await call("GET", "/api/v1/apps/tech")).json();
  expect(one.readme).toContain("# tech");
  expect(one.tasks.map((t: { name: string }) => t.name)).toEqual(["refresh"]);
  expect((await call("GET", "/api/v1/apps/nope")).statusCode).toBe(404);
});

test("删除：没有任务直接 204；挂着任务要说怎么处理，detach 取消挂靠并暂停，delete 一并删", async () => {
  attach();
  const ask = await call("DELETE", "/api/v1/apps/tech");
  expect(ask.statusCode).toBe(409);
  expect(ask.json()).toMatchObject({
    error: "app_has_tasks",
    tasks: ["refresh"],
  });
  expect((await call("GET", "/api/v1/apps/tech")).statusCode).toBe(200);

  expect(
    (await call("DELETE", "/api/v1/apps/tech?tasks=detach")).statusCode,
  ).toBe(204);
  expect((await call("GET", "/api/v1/apps/tech")).statusCode).toBe(404);
  expect(kit.service.list()[0]).toMatchObject({
    app: null,
    enabled: false,
    pausedReason: "app-removed",
  });
});

test("删除带 tasks=delete：挂着的任务一并删掉", async () => {
  attach();
  expect(
    (await call("DELETE", "/api/v1/apps/tech?tasks=delete")).statusCode,
  ).toBe(204);
  expect(kit.service.list()).toHaveLength(0);
});

test("历史带解析后的来源；回退要 sha，未知的提交 400", async () => {
  const history = (await call("GET", "/api/v1/apps/tech/history")).json();
  expect(history.commits[0]).toMatchObject({
    source: { kind: "user" },
  });
  expect(
    (await call("GET", "/api/v1/apps/tech/history?limit=0")).statusCode,
  ).toBe(400);
  expect((await call("POST", "/api/v1/apps/tech/restore", {})).statusCode).toBe(
    400,
  );
  expect(
    (await call("POST", "/api/v1/apps/tech/restore", { sha: "0".repeat(40) }))
      .statusCode,
  ).toBe(400);
});

test("授权：给界面新建的会话；缺 sessionId 400，会话不在 404", async () => {
  expect(
    (await call("POST", "/api/v1/apps/tech/grant", { sessionId: "s9" }))
      .statusCode,
  ).toBe(204);
  expect(granted).toEqual([["s9", "tech"]]);
  expect((await call("POST", "/api/v1/apps/tech/grant", {})).statusCode).toBe(
    400,
  );
  expect(
    (await call("POST", "/api/v1/apps/tech/grant", { sessionId: "gone" }))
      .statusCode,
  ).toBe(404);
  expect(
    (await call("POST", "/api/v1/apps/nope/grant", { sessionId: "s9" }))
      .statusCode,
  ).toBe(404);
});

test("static 应用没有启停；日志是空串", async () => {
  for (const action of ["start", "stop", "restart"])
    expect((await call("POST", `/api/v1/apps/tech/${action}`)).statusCode).toBe(
      400,
    );
  expect((await call("GET", "/api/v1/apps/tech/log")).json()).toEqual({
    text: "",
  });
  // 构建日志同样是空串；source 只认 run / build
  expect(
    (await call("GET", "/api/v1/apps/tech/log?source=build")).json(),
  ).toEqual({ text: "" });
  expect(
    (await call("GET", "/api/v1/apps/tech/log?source=nope")).statusCode,
  ).toBe(400);
});

test("详情带 status：构建、进程与健康汇成一个阶段", async () => {
  const view = (await call("GET", "/api/v1/apps/tech")).json();
  expect(view.status).toMatchObject({
    phase: "ready",
    build: { state: "none", at: null, error: null },
    health: null,
    entry: null,
    pending: false,
  });
  // 列表也带 status，但不带 pending（不遍历目录）
  const list = (await call("GET", "/api/v1/apps")).json();
  expect(list.apps[0].status.phase).toBe("ready");
  expect(list.apps[0].status.pending).toBeUndefined();
});

test("重启失败时 409 app_failed：阶段与原因经 toHttp 回给界面", async () => {
  // static 带 build 也能重启（重新构建）：构建命令失败就是 app_failed
  writeFileSync(
    path.join(apps.dirOf("tech"), "app.yaml"),
    "type: static\nbuild:\n  command: echo boom >&2; exit 1\n",
  );
  const res = await call("POST", "/api/v1/apps/tech/restart");
  expect(res.statusCode).toBe(409);
  expect(res.json()).toEqual({
    error: "app_failed",
    message: "build: build exited with code 1",
  });
  // 旧页面还在：阶段仍是 ready，只有构建标成失败
  const view = (await call("GET", "/api/v1/apps/tech")).json();
  expect(view.status.phase).toBe("ready");
  expect(view.status.build).toMatchObject({
    state: "failed",
    error: "build exited with code 1",
  });
  expect(
    (await call("GET", "/api/v1/apps/tech/log?source=build")).json().text,
  ).toContain("boom");
});

// ---- 从 git 仓库安装与从上游更新（§8）：接口形状、状态码与 body 校验 ----

const git =
  (repo: string) =>
  (...args: string[]): string =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo, stdio: "pipe" },
    ).toString();

/** 上游仓库（`example.test/acme/news`）与指向它的 AppService：真 git，不 mock。 */
function withUpstream(): { service: AppService; head: string; dir: string } {
  const upstream = makeTmpDir("yuanshu-apps-api-upstream-");
  const dir = path.join(upstream, "acme/news");
  mkdirSync(path.join(dir, "public"), { recursive: true });
  writeFileSync(
    path.join(dir, "APP.md"),
    "---\nname: news\ndescription: 新闻汇总\n---\n\n# news\n",
  );
  writeFileSync(path.join(dir, "app.yaml"), "type: static\n");
  writeFileSync(path.join(dir, ".gitignore"), "");
  writeFileSync(path.join(dir, "public/index.html"), "<h1>news</h1>");
  const repo = git(dir);
  repo("init", "-q", "-b", "main");
  repo("add", "-A");
  repo("commit", "-q", "-m", "first");
  const head = repo("rev-parse", "HEAD").trim();
  const service = new AppService({
    store: new AppStore(openDatabase(makeTmpDir("yuanshu-apps-api-git-"))),
    home: makeTmpDir("yuanshu-apps-api-git-home-"),
    local: new LocalEnv(),
    listen: async (port) => ({ port, close: async () => {} }),
    range: { from: 40040, to: 40049 },
    reserved: () => [],
    serverPort: () => null,
    authorize: () => true,
    commitDelayMs: 30,
    git: new GitRunner({
      remote: (url) => path.join(upstream, url.split("/").slice(1).join("/")),
    }),
  });
  return { service, head, dir };
}

test("安装：预览 200 给会执行的内容；安装 201；body 不对 400", async () => {
  const { service, head } = withUpstream();
  const router = Fastify();
  appsApi(router, {
    apps: service,
    tasks: kit.service,
    grantApp: () => true,
  });
  await router.ready();
  const post = (url: string, payload?: unknown) =>
    router.inject({
      method: "POST",
      url,
      ...(payload === undefined ? {} : { payload: payload as never }),
    });
  try {
    const preview = await post("/api/v1/apps/install/preview", {
      source: "example.test/acme/news",
      ref: "main",
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      name: "news",
      type: "static",
      source: { url: "example.test/acme/news", ref: "main", commit: head },
    });
    // 缺 source、ref 给了空串都是 400
    expect(
      (await post("/api/v1/apps/install/preview", {})).json(),
    ).toMatchObject({ error: "bad_request", message: "source is required" });
    expect(
      (await post("/api/v1/apps/install/preview", { source: "", ref: "x" }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await post("/api/v1/apps/install/preview", {
          source: "example.test/acme/news",
          ref: 3,
        })
      ).json(),
    ).toMatchObject({
      error: "bad_request",
      message: "ref must be a branch or tag name",
    });
    // 来源不合法：400 bad_source
    const badSource = await post("/api/v1/apps/install/preview", {
      source: "npm-thing",
    });
    expect(badSource.statusCode).toBe(400);
    expect(badSource.json().error).toBe("bad_source");

    // 安装：commit 必须是 40 位十六进制
    for (const commit of [undefined, "abc", "z".repeat(40)]) {
      expect(
        (
          await post("/api/v1/apps/install", {
            source: "example.test/acme/news",
            ...(commit === undefined ? {} : { commit }),
          })
        ).json(),
      ).toMatchObject({ error: "bad_request", message: "commit is required" });
    }
    const stale = await post("/api/v1/apps/install", {
      source: "example.test/acme/news",
      commit: "0".repeat(40),
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe("source_changed");
    const installed = await post("/api/v1/apps/install", {
      source: "example.test/acme/news",
      commit: head,
    });
    expect(installed.statusCode).toBe(201);
    expect(installed.json()).toMatchObject({ name: "news", kind: "static" });
    // 来源由界面的用户动作而来
    expect(installed.json().origin).toEqual({ by: "user" });
    // 详情带来源与合并状态（列表不带）
    const detail = (
      await router.inject({
        method: "GET",
        url: "/api/v1/apps/news",
      })
    ).json();
    expect(detail.source).toMatchObject({ branch: "main", pinned: false });
    expect(detail.merging).toBe(false);
    const list = (
      await router.inject({ method: "GET", url: "/api/v1/apps" })
    ).json();
    expect(list.apps[0].source).toBeUndefined();
    expect(list.apps[0].merging).toBeUndefined();
  } finally {
    await router.close();
    await service.stop();
  }
});

test("更新：check 200；body 里 to 不对 400；没有来源 400 not_updatable；abort 不在合并中 409", async () => {
  const { service, head } = withUpstream();
  const router = Fastify();
  appsApi(router, {
    apps: service,
    tasks: kit.service,
    grantApp: () => true,
  });
  await router.ready();
  const post = (url: string, payload?: unknown) =>
    router.inject({
      method: "POST",
      url,
      ...(payload === undefined ? {} : { payload: payload as never }),
    });
  try {
    await service.installFromSource(
      { source: "example.test/acme/news" },
      head,
      { by: "user" },
    );
    const check = await post("/api/v1/apps/news/update/check");
    expect(check.statusCode).toBe(200);
    expect(check.json()).toMatchObject({ updatable: true, upToDate: true });
    for (const to of [undefined, "HEAD", "Z".repeat(40)])
      expect(
        (await post("/api/v1/apps/news/update", { to })).json(),
      ).toMatchObject({ error: "bad_request", message: "to is required" });
    const abort = await post("/api/v1/apps/news/update/abort");
    expect(abort.statusCode).toBe(409);
    expect(abort.json().error).toBe("not_merging");
    expect((await post("/api/v1/apps/nope/update/check")).statusCode).toBe(404);

    // 本机创建的应用：两条更新接口都说不能更新
    await service.create(
      { name: "local", description: "x", type: "static" },
      { by: "user" },
    );
    expect(
      (await post("/api/v1/apps/local/update/check")).json(),
    ).toMatchObject({ updatable: false, reason: "no_source" });
    const noSource = await post("/api/v1/apps/local/update", {
      to: "0".repeat(40),
    });
    expect(noSource.statusCode).toBe(400);
    expect(noSource.json().error).toBe("not_updatable");
  } finally {
    await router.close();
    await service.stop();
  }
});
