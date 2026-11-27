import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { beforeEach, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { AppRepo, formatSubject, parseSubject } from "./repo.js";

const run = promisify(execFile);

let dir: string;
let repo: AppRepo;
const write = (rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
};

beforeEach(async () => {
  dir = makeTmpDir("yuanshu-app-repo-");
  repo = new AppRepo(dir);
  write("APP.md", "v1");
  write("public/index.html", "<h1>1</h1>");
  write("data/feed.json", "{}");
  write("node_modules/x/index.js", "dep");
  expect(await repo.init()).toBe(true);
});

test("init 写 .git/info/exclude，不写 .gitignore：data/ 与固定排除不进历史", async () => {
  expect(existsSync(path.join(dir, ".gitignore"))).toBe(false);
  expect(
    readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8"),
  ).toContain("/data/");
  const sha = await repo.commitAll("register");
  expect(sha).toMatch(/^[0-9a-f]{7,}$/);
  const log = await repo.log();
  expect(log).toHaveLength(1);
  expect(log[0]?.subject).toBe("register");
  // 数据变了不算改动
  write("data/feed.json", '{"items":[1]}');
  expect(await repo.dirty()).toBe(false);
  expect(await repo.commitAll("noop")).toBeNull();
  // 目录里没提交的文件也不该出现在历史里
  const tracked = await new AppRepo(dir).log();
  expect(tracked).toHaveLength(1);
  expect(existsSync(path.join(dir, "node_modules"))).toBe(true);
});

test(".gitignore 里列的也不进提交；data/ 与源码里的 src/data/ 区分开", async () => {
  write(".gitignore", "dist/\nsetup.local.json\n");
  write("dist/bundle.js", "bundled");
  write("setup.local.json", "{}");
  write("src/data/seed.json", "[]");
  write("data/x.json", "{}");
  await repo.commitAll("one");
  const { stdout } = await run("git", ["-C", dir, "ls-files"]);
  const listed = stdout.split("\n").filter((l) => l !== "");
  expect(listed).not.toContain("dist/bundle.js");
  expect(listed).not.toContain("setup.local.json");
  expect(listed).not.toContain("data/x.json");
  expect(listed).toEqual(
    expect.arrayContaining(["src/data/seed.json", "APP.md"]),
  );
});

test("writeExclude 把固定排除与调用方补的行写进 info/exclude", async () => {
  repo.writeExclude(["/build/", "*.tsbuildinfo"]);
  const text = readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8");
  expect(text).toContain("/data/");
  expect(text).toContain("node_modules/");
  expect(text).toContain("/build/");
  expect(text).toContain("*.tsbuildinfo");
  await repo.commitAll("one");
  write("build/out.js", "x");
  write("tsconfig.tsbuildinfo", "{}");
  expect(await repo.dirty()).toBe(false);
});

test("提交信息带来源会话；读回来认得出", async () => {
  await repo.commitAll("first");
  write("APP.md", "v2");
  const subject = formatSubject(
    { kind: "agent", session: "s1" },
    "title bigger",
  );
  expect(await repo.commitAll(subject)).not.toBeNull();
  const [latest] = await repo.log();
  expect(parseSubject(latest?.subject ?? "")).toEqual({
    source: { kind: "agent", session: "s1" },
    summary: "title bigger",
  });
});

test("回退：文件回到那一版（新增的删掉、删掉的回来），作为新提交；没提交的改动先记下来", async () => {
  await repo.commitAll("v1");
  const [first] = await repo.log();
  write("APP.md", "v2");
  write("public/new.html", "new");
  await repo.commitAll("v2");
  write("public/index.html", "<h1>dirty</h1>");

  const sha = await repo.restore(first?.sha ?? "", "restore v1");
  expect(sha).toMatch(/^[0-9a-f]{7,}$/);
  expect(readFileSync(path.join(dir, "APP.md"), "utf8")).toBe("v1");
  expect(existsSync(path.join(dir, "public/new.html"))).toBe(false);
  expect(readFileSync(path.join(dir, "public/index.html"), "utf8")).toBe(
    "<h1>1</h1>",
  );
  // 运行时数据不受回退影响
  expect(existsSync(path.join(dir, "data/feed.json"))).toBe(true);
  const log = await repo.log();
  // v1, v2, 没提交的 dirty 被记成 external, 回退
  expect(log.map((c) => c.subject)).toEqual([
    "restore v1",
    "external",
    "v2",
    "v1",
  ]);
});

test("回退到当前一样的版本返回 null；sha 不合法或不存在返回 false", async () => {
  await repo.commitAll("v1");
  const [head] = await repo.log();
  expect(await repo.restore(head?.sha ?? "", "same")).toBeNull();
  expect(await repo.restore("not-a-sha", "x")).toBe(false);
  expect(await repo.restore("0123456789abcdef", "x")).toBe(false);
});

test("没有仓库时一律退化成没有历史", async () => {
  const bare = new AppRepo(makeTmpDir("yuanshu-app-norepo-"));
  expect(await bare.log()).toEqual([]);
  expect(await bare.commitAll("x")).toBeNull();
  expect(await bare.dirty()).toBe(false);
  expect(await bare.restore("abcdef0", "x")).toBe(false);
});

// ---- 来源与更新（docs/model/apps.md §8）----

const gitIn =
  (repo: string) =>
  (...args: string[]) =>
    run(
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
      { cwd: repo },
    );

/** 在 dir 里建一个提交；files 是相对路径 → 内容。 */
async function _commit(
  dir: string,
  message: string,
  files: Record<string, string>,
) {
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  const git = gitIn(dir);
  await git("add", "-A");
  await git("commit", "-q", "-m", message);
}

test("merging 与 commitAll：合并停在冲突上时不提交（否则会把冲突标记记进历史）", async () => {
  const git = gitIn(dir);
  write("APP.md", "shared\n");
  await repo.commitAll("base");
  await git("branch", "other");
  write("APP.md", "local\n");
  await repo.commitAll("local");
  await git("checkout", "-q", "other");
  write("APP.md", "upstream\n");
  await repo.commitAll("upstream");
  await git("checkout", "-q", "-");

  const merged = await repo.mergeUpstream("other", "merge other");
  expect(merged.result).toBe("conflict");
  expect(repo.merging()).toBe(true);
  expect(await repo.conflicts()).toEqual(["APP.md"]);
  const head = await repo.headSha();
  // 冲突期间暂停提交：带了标记的文件不许进历史
  expect(await repo.commitAll("nope")).toBeNull();
  expect(await repo.headSha()).toBe(head);
  // 消掉标记之后能收尾，历史里多一个合并提交
  write("APP.md", "both\n");
  expect(await repo.finishMerge("finish")).toMatch(/^[0-9a-f]{7,}$/);
  expect(repo.merging()).toBe(false);
  const log = await repo.log();
  // 合并提交在前，它的第一个父提交是合并之前的本地头
  expect(log[0]?.subject).toBe("finish");
  expect(log[1]?.subject).toBe("local");
});

test("mergeUpstream：合得上、冲突、失败三种结果；失败时带 git 的原话", async () => {
  const git = gitIn(dir);
  await repo.commitAll("base");
  await git("branch", "clean");
  await git("checkout", "-q", "clean");
  write("public/two.html", "two");
  await repo.commitAll("two");
  await git("checkout", "-q", "-");
  write("public/three.html", "three");
  await repo.commitAll("three");
  // 两个分支改的不是一个文件：合得上
  expect((await repo.mergeUpstream("clean", "merge clean")).result).toBe(
    "merged",
  );
  expect(repo.merging()).toBe(false);
  expect(existsSync(path.join(dir, "public/two.html"))).toBe(true);
  // 不存在的 rev：失败，不是冲突
  const failed = await repo.mergeUpstream("origin/nope", "merge nope");
  expect(failed.result).toBe("failed");
  expect(failed.output.length).toBeGreaterThan(0);
  // 以 - 开头的 rev 直接不传给 git
  expect(await repo.mergeUpstream("--upload-pack=sh", "x")).toEqual({
    result: "failed",
    output: "bad upstream",
  });
});

test("withMarkers：还带标记的列出来；文件被删算没有", async () => {
  write("a.txt", "ok\n");
  write("b.txt", "<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> up\n");
  write("c.txt", ">>>>>>> up\n");
  write("d.txt", "no markers here\n");
  expect(
    await repo.withMarkers(["a.txt", "b.txt", "c.txt", "d.txt", "gone.txt"]),
  ).toEqual(["b.txt", "c.txt"]);
});

test("incoming / ahead / changedFiles：上游多的、本地多的、合并会动的文件", async () => {
  const git = gitIn(dir);
  await repo.commitAll("base");
  await git("branch", "up");
  await git("checkout", "-q", "up");
  write("public/up.html", "up");
  await repo.commitAll("up one");
  await git("checkout", "-q", "-");
  write("public/local.html", "local");
  await repo.commitAll("local");

  const incoming = await repo.incoming("up", 50);
  expect(incoming.map((c) => c.subject)).toEqual(["up one"]);
  expect(incoming[0]?.sha).toMatch(/^[0-9a-f]{40}$/);
  expect(incoming[0]?.ts).toBeGreaterThan(0);
  expect(await repo.ahead("up")).toBe(1);
  // HEAD...up 只看上游那一侧：合并会带进来的文件
  expect(await repo.changedFiles("up")).toBe(1);
  // 不存在的上游与非法 rev 都是安全的空值
  expect(await repo.incoming("origin/nope", 50)).toEqual([]);
  expect(await repo.ahead("-x")).toBe(0);
  expect(await repo.changedFiles("--output=/tmp/x")).toBe(0);
});

test("upstream：有跟踪分支时是 origin/<分支>；detached 时 branch 与 upstream 都是 null", async () => {
  await repo.commitAll("base");
  const base = makeTmpDir("yuanshu-app-upstream-");
  await run("git", ["clone", "-q", dir, base]);
  const cloned = new AppRepo(base);
  expect(await cloned.branch()).not.toBeNull();
  expect(await cloned.upstream()).toBe(`origin/${await cloned.branch()}`);
  expect(await cloned.originUrl()).toBe(dir);
  // 本机创建的应用没有 origin
  expect(await repo.originUrl()).toBeNull();

  await gitIn(base)("checkout", "-q", "--detach");
  expect(await cloned.branch()).toBeNull();
  expect(await cloned.upstream()).toBeNull();
});

test("revSha / fileAt：认提交号与 rev，非法参数不传给 git", async () => {
  await repo.commitAll("base");
  const head = (await repo.headSha()) ?? "";
  expect(head).toMatch(/^[0-9a-f]{40}$/);
  expect(await repo.revSha("HEAD")).toBe(head);
  expect(await repo.fileAt(head, "APP.md")).toBe("v1");
  expect(await repo.fileAt(head, "nope.txt")).toBeNull();
  expect(await repo.revSha("-x")).toBeNull();
  expect(await repo.revSha("HEAD~1..HEAD")).toBeNull();
  expect(await repo.fileAt(head, "-p")).toBeNull();
  expect(await repo.fileAt("--output=x", "APP.md")).toBeNull();
});

test("tracked：仓库跟踪的文件（不含被排除的 data/ 与依赖目录）", async () => {
  await repo.commitAll("base");
  expect((await repo.tracked()).sort()).toEqual([
    "APP.md",
    "public/index.html",
  ]);
});

test("abortMerge / resetHard / finishMerge：回到合并前", async () => {
  const git = gitIn(dir);
  write("APP.md", "shared\n");
  await repo.commitAll("base");
  await git("branch", "other");
  write("APP.md", "local\n");
  await repo.commitAll("local");
  await git("checkout", "-q", "other");
  write("APP.md", "upstream\n");
  await repo.commitAll("upstream");
  await git("checkout", "-q", "-");

  expect((await repo.mergeUpstream("other", "merge other")).result).toBe(
    "conflict",
  );
  expect(await repo.abortMerge()).toBe(true);
  expect(repo.merging()).toBe(false);
  expect(readFileSync(path.join(dir, "APP.md"), "utf8")).toBe("local\n");

  const merged = await repo.mergeUpstream("other", "merge other");
  expect(merged.result).toBe("conflict");
  write("APP.md", "both\n");
  expect(await repo.finishMerge("finish")).not.toBeNull();
  // 合并提交：第一个父提交就是合并之前的本地头
  expect(await repo.resetHard("HEAD^1")).toBe(true);
  expect(readFileSync(path.join(dir, "APP.md"), "utf8")).toBe("local\n");
});

test("不是仓库时来源操作一律给安全的空值", async () => {
  const bare = new AppRepo(makeTmpDir("yuanshu-app-norepo2-"));
  expect(bare.merging()).toBe(false);
  expect(await bare.headSha()).toBeNull();
  expect(await bare.originUrl()).toBeNull();
  expect(await bare.branch()).toBeNull();
  expect(await bare.upstream()).toBeNull();
  expect(await bare.revSha("HEAD")).toBeNull();
  expect(await bare.incoming("origin/main", 10)).toEqual([]);
  expect(await bare.ahead("origin/main")).toBe(0);
  expect(await bare.changedFiles("origin/main")).toBe(0);
  expect(await bare.fileAt("HEAD", "APP.md")).toBeNull();
  expect(await bare.tracked()).toEqual([]);
  expect((await bare.mergeUpstream("origin/main", "x")).result).toBe("failed");
  expect(await bare.conflicts()).toEqual([]);
  expect(await bare.withMarkers(["APP.md"])).toEqual([]);
  expect(await bare.finishMerge("x")).toBeNull();
  expect(await bare.abortMerge()).toBe(false);
  expect(await bare.resetHard("HEAD")).toBe(false);
});
