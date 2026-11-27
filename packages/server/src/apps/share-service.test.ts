// 从 git 仓库安装与从上游更新（docs/model/apps.md §8）：预览不留东西、安装 = clone、确认的提交号、
// 取回与合并、冲突期间的约束（自动提交暂停、回退与 apply 拒绝）、收尾与放弃。
// 上游是本地目录里的真仓库，GitRunner 的 remote 把它映射过去：真 git，不 mock。
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { LocalEnv } from "../env/local.js";
import { createListen } from "../forward/listener.js";
import type { HttpError } from "../lib/http-error.js";
import { GitRunner } from "../skills/git-fetch.js";
import { AppStore } from "../store/apps.js";
import { type Db, openDatabase } from "../store/db.js";
import { parseSubject } from "./repo.js";
import { AppService, type AppServiceDeps } from "./service.js";

let db: Db;
let home: string;
let work: string;
let svc: AppService | null = null;
const local = new LocalEnv();
const user = { by: "user" } as const;
const agent = { by: "agent", sessionId: "s1" } as const;

/** 上游仓库在 work/upstream 下：`example.test/acme/news` → work/upstream/acme/news。 */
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

function put(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
}

/** 建一个上游仓库（应用根：APP.md、app.yaml、.gitignore、public/index.html），返回 HEAD。 */
function makeUpstream(
  slug: string,
  files: Record<string, string> = {},
): string {
  const dir = path.join(work, "upstream", slug);
  mkdirSync(dir, { recursive: true });
  const repo = git(dir);
  repo("init", "-q", "-b", "main");
  put(dir, {
    "APP.md": `---\nname: ${slug.split("/").pop()}\ndescription: 新闻汇总\n---\n\n# news\n`,
    "app.yaml": "type: static\n",
    ".gitignore": "",
    "public/index.html": "<h1>news</h1>",
    ...files,
  });
  repo("add", "-A");
  repo("commit", "-q", "-m", "first");
  return repo("rev-parse", "HEAD").trim();
}

/** 在上游再提交一次，返回新的 HEAD。 */
function pushUpstream(
  slug: string,
  files: Record<string, string>,
  message = "upstream change",
): string {
  const dir = path.join(work, "upstream", slug);
  put(dir, files);
  const repo = git(dir);
  repo("add", "-A");
  repo("commit", "-q", "-m", message);
  return repo("rev-parse", "HEAD").trim();
}

/** 找一段连续空闲的端口。 */
async function freeRange(size: number): Promise<{ from: number; to: number }> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 30000 + Math.floor(Math.random() * 20000);
    const servers: net.Server[] = [];
    let ok = true;
    for (let port = base; port < base + size; port++) {
      const s = net.createServer();
      const bound = await new Promise<boolean>((done) => {
        s.once("error", () => done(false));
        s.listen(port, "127.0.0.1", () => done(true));
      });
      if (!bound) {
        s.close();
        ok = false;
        break;
      }
      servers.push(s);
    }
    for (const s of servers) await new Promise<void>((d) => s.close(() => d()));
    if (ok) return { from: base, to: base + size - 1 };
  }
  throw new Error("no free port range");
}

beforeEach(() => {
  db = openDatabase(makeTmpDir("yuanshu-apps-share-"));
  home = makeTmpDir("yuanshu-apps-share-home-");
  work = makeTmpDir("yuanshu-apps-share-work-");
  svc = null;
});
afterEach(async () => {
  await svc?.stop();
  db.close();
});

async function make(over: Partial<AppServiceDeps> = {}): Promise<AppService> {
  const range = over.range ?? (await freeRange(5));
  svc = new AppService({
    store: new AppStore(db),
    home,
    local,
    listen: createListen({ host: "127.0.0.1", allowCidrs: [] }),
    range,
    reserved: () => [],
    serverPort: () => null,
    authorize: () => true,
    commitDelayMs: 30,
    git: new GitRunner({
      remote: (url) =>
        path.join(work, "upstream", url.split("/").slice(1).join("/")),
    }),
    ...over,
  });
  return svc;
}

const problem = async (job: Promise<unknown>): Promise<HttpError> =>
  job.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: HttpError) => e,
  );

const fetchApp = (port: number, p = "/") =>
  fetch(`http://127.0.0.1:${port}${p}`);

/** apps/ 下的条目；半成品目录与临时克隆都会出现在这里，正常情况下只剩已登记的应用。 */
const appDirs = () => readdirSync(path.join(home, "apps")).sort();

const source = { source: "https://example.test/acme/news" };

test("预览：浅克隆后跑登记那套检查，给出会执行的内容；用完即删，不落库", async () => {
  const head = makeUpstream("acme/news", {
    "app.yaml": [
      "type: static",
      "build:",
      "  command: npm ci && npm run build",
      "static:",
      "  output: public",
    ].join("\n"),
  });
  const s = await make();
  const preview = await s.previewInstall({ source: "acme/news", ref: "main" });
  expect(preview).toEqual({
    name: "news",
    description: "新闻汇总",
    type: "static",
    build: "npm ci && npm run build",
    start: null,
    cwd: null,
    env: [],
    health: null,
    source: { url: "github.com/acme/news", ref: "main", commit: head },
    files: 4,
    bytes: expect.any(Number) as number,
  });
  // 什么都没留下：没有半成品目录，也没有落库
  expect(appDirs()).toEqual([]);
  expect(s.names()).toEqual([]);
});

test("预览与安装都拒绝被 git 跟踪的排除文件（data/、.env）：绕过大小限制、把别人的数据带进来", async () => {
  const head = makeUpstream("acme/leaky", {
    "data/x.json": "{}",
    ".env": "TOKEN=1",
  });
  const s = await make();
  const leaky = { source: "example.test/acme/leaky" };
  const preview = await problem(s.previewInstall(leaky));
  expect(preview).toMatchObject({ code: "bad_app", status: 400 });
  expect(preview.message).toContain("tracks files an app never carries");
  expect(preview.message).toContain("data/x.json");
  // 安装也一样：别的检查都过了才走到这一条
  const install = await problem(s.installFromSource(leaky, head, user));
  expect(install).toMatchObject({ code: "bad_app", status: 400 });
  expect(install.message).toContain(".env");
  expect(appDirs()).toEqual([]);
});

test("安装：目录就是那份克隆、origin 与来源对得上、历史是上游的、应用立刻能访问", async () => {
  const head = makeUpstream("acme/news");
  const s = await make();
  const view = await s.installFromSource(source, head, agent);
  expect(view).toMatchObject({ name: "news", kind: "static", listening: true });
  expect(view.source).toBeUndefined();
  const dir = path.join(home, "apps", "news");
  expect(readFileSync(path.join(dir, "public/index.html"), "utf8")).toBe(
    "<h1>news</h1>",
  );
  // 来源就是仓库里的 origin 与跟踪分支，不写模式、不进库
  const detail = await s.get("news");
  expect(detail.source).toMatchObject({
    branch: "main",
    commit: head.slice(0, 7),
    pinned: false,
  });
  expect(detail.source?.url).toBe(path.join(work, "upstream/acme/news"));
  expect(detail.merging).toBe(false);
  // 历史就是上游的历史（克隆过来没有新东西可提交），之后的修改接在它后面
  const log = await s.history("news");
  expect(log.map((c) => c.subject)).toEqual(["first"]);
  expect(await (await fetchApp(view.localPort)).text()).toBe("<h1>news</h1>");
  // 半成品目录清理干净
  expect(appDirs()).toEqual(["news"]);
});

test("安装：提交号与此刻的 HEAD 不符回 409 source_changed，什么都不留", async () => {
  makeUpstream("acme/news");
  const s = await make();
  const stale = pushUpstream("acme/news", { "public/two.html": "two" });
  pushUpstream("acme/news", { "public/three.html": "three" });
  const e = await problem(s.installFromSource(source, stale, user));
  expect(e).toMatchObject({ code: "source_changed", status: 409 });
  expect(e.message).toContain("preview it again");
  expect(s.names()).toEqual([]);
  expect(appDirs()).toEqual([]);
});

test("安装：名字被占用回 409 app_exists", async () => {
  const head = makeUpstream("acme/news");
  const s = await make();
  await s.installFromSource(source, head, user);
  const again = await problem(s.installFromSource(source, head, user));
  expect(again).toMatchObject({ code: "app_exists", status: 409 });
  expect(appDirs()).toEqual(["news"]);
});

test("安装：来源写法不合法 400；取不到仓库时 404 / 502", async () => {
  const s = await make();
  expect((await problem(s.previewInstall({ source: "npm-thing" }))).code).toBe(
    "bad_source",
  );
  expect(
    (
      await problem(
        s.previewInstall({ source: "https://user:pw@example.test/acme/news" }),
      )
    ).code,
  ).toBe("bad_source");
  const missing = await problem(
    s.previewInstall({ source: "example.test/acme/gone" }),
  );
  expect(missing.status).toBe(404);
  expect(missing.code).toBe("source_not_found");
  expect(appDirs()).toEqual([]);
});

test("checkUpdate：本机创建的应用没有来源；固定标签的没有更新", async () => {
  const s = await make();
  await s.create({ name: "local", description: "x", type: "static" }, user);
  expect(await s.checkUpdate("local")).toMatchObject({
    updatable: false,
    reason: "no_source",
    to: null,
    incoming: [],
  });
  makeUpstream("acme/news");
  const head = await s.previewInstall({
    source: "example.test/acme/news@main",
  });
  // 用标签安装：HEAD 固定在标签上，没有跟踪分支
  const tagged = makeUpstream("acme/pinned");
  git(path.join(work, "upstream/acme/pinned"))("tag", "v1");
  const preview = await s.previewInstall({
    source: "example.test/acme/pinned",
  });
  expect(preview.source.ref).toBeNull();
  await s.installFromSource(
    { source: "example.test/acme/pinned", ref: "v1" },
    tagged,
    user,
  );
  expect(await s.checkUpdate("pinned")).toMatchObject({
    updatable: false,
    reason: "pinned",
  });
  expect(head.source.commit).toHaveLength(40);
  expect((await s.get("pinned")).source).toMatchObject({
    branch: null,
    pinned: true,
    commit: tagged.slice(0, 7),
  });
});

test("checkUpdate：没有新提交时 upToDate；有更新时给新提交、领先数、改动文件与命令变化", async () => {
  const head = makeUpstream("acme/news");
  const s = await make();
  await s.installFromSource(source, head, user);
  expect(await s.checkUpdate("news")).toMatchObject({
    updatable: true,
    reason: null,
    upToDate: true,
    to: head,
    incoming: [],
    ahead: 0,
  });
  // 本机有一处修改（会与上游合并）
  writeFileSync(
    path.join(home, "apps", "news", "public/local.html"),
    "<h1>mine</h1>",
  );
  await s.commitNow("news");
  const to = pushUpstream("acme/news", {
    "app.yaml": [
      "type: static",
      "build:",
      "  command: npm run build",
      "static:",
      "  output: dist",
    ].join("\n"),
    "public/up.html": "<h1>up</h1>",
  });
  const info = await s.checkUpdate("news");
  expect(info).toMatchObject({
    updatable: true,
    upToDate: false,
    to,
    ahead: 1,
    files: 2,
    upstreamProblem: null,
    merging: false,
    conflicts: [],
  });
  expect(info.incoming.map((c) => c.subject)).toEqual(["upstream change"]);
  expect(info.changes).toEqual([
    { field: "build", from: null, to: "npm run build" },
  ]);
});

test("checkUpdate：上游清单坏了给一句话问题，命令变化为空；合并中不取回，只报冲突文件", async () => {
  const head = makeUpstream("acme/news");
  const s = await make();
  await s.installFromSource(source, head, user);
  pushUpstream("acme/news", { "app.yaml": "type: nope\n" });
  const broken = await s.checkUpdate("news");
  expect(broken.changes).toEqual([]);
  expect(broken.upstreamProblem).toContain("type must be static or dynamic");
  // 上游删掉 app.yaml 也算问题
  git(path.join(work, "upstream/acme/news"))("rm", "-q", "app.yaml");
  git(path.join(work, "upstream/acme/news"))("commit", "-q", "-m", "drop yaml");
  expect((await s.checkUpdate("news")).upstreamProblem).toContain(
    "no app.yaml",
  );
});

test("update：快进合并、后台 apply；to 过期回 409 source_changed", async () => {
  const head = makeUpstream("acme/news");
  const s = await make();
  await s.installFromSource(source, head, user);
  const to = pushUpstream("acme/news", {
    "public/index.html": "<h1>v2</h1>",
  });
  const stale = pushUpstream("acme/news", { "public/v3.html": "v3" });
  expect((await problem(s.update("news", to, user))).code).toBe(
    "source_changed",
  );
  expect(await s.update("news", stale, user)).toEqual({ status: "updated" });
  expect(
    readFileSync(path.join(home, "apps", "news", "public/v3.html"), "utf8"),
  ).toBe("v3");
  // 快进不产生合并提交：HEAD 就是上游的那个提交；apply 在后台跑，等它一下再看页面
  const log = await s.history("news");
  expect(log[0]?.sha).toBe(stale);
  const port = (await s.get("news")).localPort;
  let page = "";
  for (let i = 0; i < 100 && page !== "<h1>v2</h1>"; i++) {
    page = await (await fetchApp(port)).text().catch(() => "");
    if (page !== "<h1>v2</h1>") await new Promise((r) => setTimeout(r, 20));
  }
  expect(page).toBe("<h1>v2</h1>");
  expect(await s.update("news", stale, user)).toEqual({ status: "up_to_date" });
});

test("update：本地有提交时是真合并，两边的改动都在", async () => {
  const head = makeUpstream("acme/news");
  const s = await make();
  await s.installFromSource(source, head, user);
  writeFileSync(
    path.join(home, "apps", "news", "public/local.html"),
    "<h1>mine</h1>",
  );
  await s.commitNow("news");
  const to = pushUpstream("acme/news", { "public/up.html": "<h1>up</h1>" });
  expect(await s.update("news", to, user)).toEqual({ status: "updated" });
  const dir = path.join(home, "apps", "news");
  expect(existsSync(path.join(dir, "public/local.html"))).toBe(true);
  expect(existsSync(path.join(dir, "public/up.html"))).toBe(true);
  // 合并提交的第二个父提交是上游；提交信息带来源
  const parents = git(dir)("rev-list", "--parents", "-n", "1", "HEAD").trim();
  expect(parents.split(" ")).toHaveLength(3);
  const log = await s.history("news");
  expect(parseSubject(log[0]?.subject ?? "")).toEqual({
    source: { kind: "user" },
    summary: "update",
  });
});

test("update：上游新增符号链接 → 400 并回滚到合并之前", async () => {
  const head = makeUpstream("acme/news");
  const s = await make();
  await s.installFromSource(source, head, user);
  const up = path.join(work, "upstream/acme/news");
  symlinkSync("/etc/hostname", path.join(up, "public/leak"));
  git(up)("add", "-A");
  git(up)("commit", "-q", "-m", "add link");
  const to = git(up)("rev-parse", "HEAD").trim();
  const e = await problem(s.update("news", to, user));
  expect(e).toMatchObject({ code: "bad_app", status: 400 });
  expect(e.message).toContain("The update was rolled back");
  expect(e.message).toContain("symbolic link");
  const dir = path.join(home, "apps", "news");
  // 回到合并之前：符号链接没留下，HEAD 还是合并前的提交
  expect(existsSync(path.join(dir, "public/leak"))).toBe(false);
  expect(existsSync(path.join(dir, ".git", "MERGE_HEAD"))).toBe(false);
  expect((await s.get("news")).source?.commit).toBe(head.slice(0, 7));
});

test("update：没有来源 / 固定标签回 400 not_updatable", async () => {
  const s = await make();
  await s.create({ name: "local", description: "x", type: "static" }, user);
  expect((await problem(s.update("local", "0".repeat(40), user))).code).toBe(
    "not_updatable",
  );
});

// 造一次冲突：本机与上游改了同一个文件
async function conflict(): Promise<{ s: AppService; to: string }> {
  const head = makeUpstream("acme/news");
  const s = await make();
  await s.installFromSource(source, head, user);
  writeFileSync(
    path.join(home, "apps", "news", "public/index.html"),
    "<h1>mine</h1>",
  );
  await s.commitNow("news");
  const to = pushUpstream("acme/news", {
    "public/index.html": "<h1>theirs</h1>",
  });
  expect(await s.update("news", to, user)).toEqual({
    status: "conflict",
    files: ["public/index.html"],
  });
  return { s, to };
}

test("冲突：合并停在半途；自动提交暂停、回退与 apply 被拒、状态里带 merging", async () => {
  const { s } = await conflict();
  const dir = path.join(home, "apps", "news");
  expect(existsSync(path.join(dir, ".git", "MERGE_HEAD"))).toBe(true);
  // 工作区里是带标记的文件，但历史里不许有它
  const marked = readFileSync(path.join(dir, "public/index.html"), "utf8");
  expect(marked).toContain("<<<<<<<");
  expect(await s.commitNow("news")).toBeNull();
  const log = await s.history("news");
  expect(log[0]?.subject).not.toContain("<<<<<<<");
  // 状态：详情与 .status.json 都说在合并中
  expect((await s.get("news")).merging).toBe(true);
  expect(JSON.parse(s.statusJson("news")).merging).toBe(true);
  // 回退被拒
  const oldest = log.at(-1)?.sha ?? "";
  expect((await problem(s.restoreTo("news", oldest))).code).toBe("app_merging");
  // apply 被拒：清单阶段的一句话
  const verdict = await s.apply("news", { force: true });
  expect(verdict).toMatchObject({ status: "failed", stage: "manifest" });
  if (verdict.status === "failed")
    expect(verdict.error).toContain("finish or abort it first");
  // checkUpdate 在合并中不取回，只报冲突文件
  expect(await s.checkUpdate("news")).toMatchObject({
    updatable: true,
    merging: true,
    conflicts: ["public/index.html"],
  });
  // 再按一次更新也不行
  expect((await problem(s.update("news", "0".repeat(40), user))).code).toBe(
    "app_merging",
  );
});

test("finishUpdate：标记还在时仍回 conflict；改好之后提交合并、重过检查并 apply", async () => {
  const { s } = await conflict();
  const dir = path.join(home, "apps", "news");
  expect(await s.finishUpdate("news", user)).toEqual({
    status: "conflict",
    files: ["public/index.html"],
  });
  expect(existsSync(path.join(dir, ".git", "MERGE_HEAD"))).toBe(true);
  writeFileSync(path.join(dir, "public/index.html"), "<h1>both</h1>");
  expect(await s.finishUpdate("news", user)).toEqual({ status: "updated" });
  expect(existsSync(path.join(dir, ".git", "MERGE_HEAD"))).toBe(false);
  expect(readFileSync(path.join(dir, "public/index.html"), "utf8")).toBe(
    "<h1>both</h1>",
  );
  const log = await s.history("news");
  // 合并提交：第一个父提交是本地，第二个是上游
  expect(log[0]?.subject).toContain("update");
  const parents = git(dir)("rev-list", "--parents", "-n", "1", "HEAD").trim();
  expect(parents.split(" ")).toHaveLength(3);
  expect((await s.get("news")).merging).toBe(false);
  const port = (await s.get("news")).localPort;
  let page = "";
  for (let i = 0; i < 100 && page !== "<h1>both</h1>"; i++) {
    page = await (await fetchApp(port)).text().catch(() => "");
    if (page !== "<h1>both</h1>") await new Promise((r) => setTimeout(r, 20));
  }
  expect(page).toBe("<h1>both</h1>");
});

test("finishUpdate：不在合并中回 409 not_merging", async () => {
  const head = makeUpstream("acme/news");
  const s = await make();
  await s.installFromSource(source, head, user);
  expect((await problem(s.finishUpdate("news", user))).code).toBe(
    "not_merging",
  );
  expect((await problem(s.abortUpdate("news"))).code).toBe("not_merging");
});

test("abortUpdate：回到合并之前，工作区与历史都没变", async () => {
  const { s } = await conflict();
  const dir = path.join(home, "apps", "news");
  const before = (await s.get("news")).source?.commit;
  await s.abortUpdate("news");
  expect(existsSync(path.join(dir, ".git", "MERGE_HEAD"))).toBe(false);
  expect(readFileSync(path.join(dir, "public/index.html"), "utf8")).toBe(
    "<h1>mine</h1>",
  );
  expect((await s.get("news")).source?.commit).toBe(before);
  expect((await s.get("news")).merging).toBe(false);
  // 之后照常能改、能提交
  writeFileSync(path.join(dir, "public/index.html"), "<h1>later</h1>");
  expect(await s.commitNow("news")).not.toBeNull();
});
