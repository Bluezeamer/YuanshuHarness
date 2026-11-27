// 应用页的纯函数：状态点、筛选、APP.md 正文、历史的来源与说明、调整草稿。
import { expect, test } from "vitest";
import type { AppPhase, BuildInfo, ProcessPhase } from "../../../api/apps";
import {
  adjustDraft,
  bodyOf,
  buildText,
  changeText,
  filterApps,
  healthText,
  resolveDraft,
  runText,
  shortUrl,
  sizeText,
  sourceLabel,
  sourceText,
  statusOf,
  summaryOf,
  updateDraft,
} from "./model";
import { appView, processStatus } from "./testkit";

test("状态：自述有问题 > 没在监听 > 阶段（构建 / 就绪 / 进程 / 健康）", () => {
  expect(statusOf(appView("a")).text).toBe("在线");
  expect(statusOf(appView("a", { problem: "x" }))).toMatchObject({
    text: "有问题",
    tone: "danger",
  });
  expect(statusOf(appView("a", { listening: false })).text).toBe(
    "地址没有启用",
  );
  const run = (phase: ProcessPhase) =>
    appView("p", {
      kind: "dynamic",
      run: {
        phase,
        pid: null,
        port: null,
        failures: 0,
        restarts: 0,
        startedAt: null,
        lastExit: null,
        nextRetryAt: null,
        error: null,
      },
    });
  expect(statusOf(run("running"))).toMatchObject({ tone: "live" });
  expect(statusOf(run("backoff"))).toMatchObject({ text: "重启中" });
  expect(statusOf(run("gave-up"))).toMatchObject({ tone: "danger" });
  expect(statusOf(run("stopped"))).toMatchObject({ text: "已停止" });
  expect(statusOf(run("starting"))).toMatchObject({ text: "启动中" });
  const phase = (p: AppPhase, build?: Partial<BuildInfo>) =>
    statusOf(
      appView("p", {
        kind: "dynamic",
        run: null,
        status: {
          phase: p,
          build: { state: "none", at: null, error: null, ...build },
        },
      }),
    );
  expect(phase("building")).toMatchObject({ text: "构建中", tone: "warn" });
  expect(phase("unhealthy")).toMatchObject({ text: "健康检查失败" });
  expect(phase("missing")).toMatchObject({ text: "还没有页面", tone: "idle" });
  // 构建失败但旧版本还在：阶段照给，再注明
  expect(phase("healthy", { state: "failed" })).toMatchObject({
    text: "运行中（最近构建失败）",
    tone: "warn",
  });
  expect(phase("stopped", { state: "failed" }).text).toBe("已停止");
});

test("buildText 与 healthText：没有 build / 没有记录时不写", () => {
  const at = new Date(Date.now() - 120_000).toISOString();
  expect(buildText({ state: "none", at: null, error: null }, Date.now())).toBe(
    null,
  );
  expect(buildText({ state: "idle", at: null, error: null }, Date.now())).toBe(
    "还没有构建过",
  );
  expect(buildText({ state: "ok", at, error: null }, Date.now())).toContain(
    "上次构建成功",
  );
  expect(buildText({ state: "failed", at, error: "x" }, Date.now())).toBe(
    "最近一次构建失败",
  );
  expect(healthText(null)).toBeNull();
  const h = { path: "/health", checkedAt: at, error: null };
  expect(healthText({ ...h, state: "unknown" })).toBeNull();
  expect(healthText({ ...h, state: "ok" })).toBe("健康检查通过（/health）");
  expect(healthText({ ...h, path: null, state: "failing" })).toBe(
    "健康检查没通过（端口）",
  );
});

test("筛选：名称或描述含关键字，按名字排序", () => {
  const apps = [
    appView("b-news", { description: "每天的资讯" }),
    appView("a-board", { description: "看板" }),
    appView("c-tool", { description: "News 小工具" }),
  ];
  expect(filterApps(apps, "").map((a) => a.name)).toEqual([
    "a-board",
    "b-news",
    "c-tool",
  ]);
  expect(filterApps(apps, " news ").map((a) => a.name)).toEqual([
    "b-news",
    "c-tool",
  ]);
});

test("APP.md 正文：去掉开头的前置信息块，没有前置信息就原样", () => {
  expect(bodyOf("---\nname: a\nkind: static\n---\n\n# 标题\n正文\n")).toBe(
    "# 标题\n正文",
  );
  expect(bodyOf("# 只有正文")).toBe("# 只有正文");
  expect(bodyOf("---\nname: a\n---\n")).toBe("");
});

test("历史：来源与说明有固定说法，agent 只露会话 id 的前 8 位", () => {
  expect(sourceLabel({ kind: "user" })).toBe("你");
  expect(sourceLabel({ kind: "agent", session: "0123456789abcdef" })).toBe(
    "agent 会话 01234567",
  );
  expect(sourceLabel({ kind: "restore" })).toBe("回退");
  expect(sourceLabel({ kind: "external" })).toBe("外部改动");
  expect(summaryOf({ source: { kind: "user" }, summary: "registered" })).toBe(
    "登记应用",
  );
  expect(
    summaryOf({ source: { kind: "agent", session: "s" }, summary: "created" }),
  ).toBe("创建应用");
  expect(summaryOf({ source: { kind: "restore" }, summary: "abc1234" })).toBe(
    "回退到 abc1234",
  );
  expect(summaryOf({ source: { kind: "external" }, summary: "" })).toBe(
    "修改了文件",
  );
});

test("用会话调整的开场草稿：英文，指向 APP.md 与应用目录", () => {
  const text = adjustDraft({ name: "tech-digest" });
  expect(text).toContain('"tech-digest"');
  expect(text).toContain('path="/apps/tech-digest/APP.md"');
  expect(text.endsWith("What I want changed: ")).toBe(true);
});

test("进程状态的一句话：重启次数、等待重启、放弃", () => {
  const s = processStatus;
  expect(runText(s())).toBe("运行中");
  expect(runText(s({ restarts: 2 }))).toBe("运行中（已自动重启 2 次）");
  expect(runText(s({ phase: "backoff", failures: 3 }))).toBe(
    "等待重启，连续失败 3 次",
  );
  expect(runText(s({ phase: "gave-up", failures: 5 }))).toContain("已停止重试");
  expect(runText(s({ phase: "stopped" }))).toBe("已停止");
  expect(runText(s({ phase: "starting" }))).toBe("启动中，等待就绪");
});

test("来源：去掉协议与 .git 后缀；一句话写仓库、分支（或固定版本）与提交", () => {
  expect(shortUrl("https://github.com/acme/news.git")).toBe(
    "github.com/acme/news",
  );
  expect(shortUrl("github.com/acme/news")).toBe("github.com/acme/news");
  const src = {
    url: "https://github.com/acme/news",
    branch: "main",
    commit: "abc1234",
    pinned: false,
  };
  expect(sourceText(src)).toBe("github.com/acme/news · main · abc1234");
  expect(sourceText({ ...src, branch: null, pinned: true })).toBe(
    "github.com/acme/news · 固定版本 · abc1234",
  );
});

test("大小与命令变化的说法", () => {
  expect(sizeText(512)).toBe("512 B");
  expect(sizeText(48_000)).toBe("47 KB");
  expect(sizeText(5 * 1024 * 1024)).toBe("5.0 MB");
  expect(
    changeText({ field: "start", from: "node a.js", to: "node b.js" }),
  ).toBe("启动命令：node a.js → node b.js");
  expect(changeText({ field: "build", from: null, to: "npm ci" })).toBe(
    "构建命令：（无） → npm ci",
  );
});

test("让 agent 更新与处理冲突的开场草稿：英文，点名 app_update 的动作与应用目录", () => {
  const update = updateDraft({ name: "news" });
  expect(update).toContain('"news"');
  expect(update).toContain("app_update (action pull)");
  expect(update).toContain('path="/apps/news/"');
  const resolve = resolveDraft({ name: "news" });
  expect(resolve).toContain(".status.json");
  expect(resolve).toContain("<<<<<<<");
  expect(resolve).toContain("app_update (action finish)");
  expect(resolve).toContain("app_update (action abort)");
});
