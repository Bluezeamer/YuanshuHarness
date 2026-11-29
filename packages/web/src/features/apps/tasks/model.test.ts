import { describe, expect, test } from "vitest";
import { fmtDateTime } from "../../../ui";
import {
  adjustDraft,
  blankEditable,
  deliverTargets,
  durationText,
  editableOf,
  newTaskOf,
  patchOf,
  problemOf,
  sectionsOf,
  statusOf,
  whenText,
} from "./model";
import { lastRunOf, run, scriptTask, sessionTask, wakeTask } from "./testkit";

describe("statusOf：运行中 > 暂停 > 上次失败 > 有被拒动作 > 正常", () => {
  test("各档", () => {
    expect(statusOf(scriptTask("a", { running: true }))).toMatchObject({
      text: "运行中",
      motion: "pulse",
    });
    expect(
      statusOf(scriptTask("a", { enabled: false, pausedReason: "user" })),
    ).toEqual({ text: "已暂停", tone: "idle" });
    expect(
      statusOf(scriptTask("a", { enabled: false, pausedReason: "failures" })),
    ).toEqual({ text: "连续失败，已暂停", tone: "danger" });
    expect(
      statusOf(
        scriptTask("a", { enabled: false, pausedReason: "target-gone" }),
      ),
    ).toMatchObject({ tone: "warn" });
    expect(
      statusOf(scriptTask("a", { enabled: false, pausedReason: "completed" })),
    ).toEqual({ text: "已完成", tone: "idle" });
    const failed = run("r", { status: "failed" });
    expect(statusOf(scriptTask("a", { lastRun: lastRunOf(failed) }))).toEqual({
      text: "上次失败",
      tone: "danger",
    });
    const denied = run("r", {
      denials: [{ tool: "bash", summary: "x", reason: "y", appeal: "none" }],
    });
    expect(statusOf(scriptTask("a", { lastRun: lastRunOf(denied) }))).toEqual({
      text: "有被拒动作",
      tone: "warn",
    });
    expect(statusOf(scriptTask("a"))).toEqual({
      text: "还没运行过",
      tone: "idle",
    });
    expect(statusOf(scriptTask("a", { lastRun: lastRunOf(run("r")) }))).toEqual(
      { text: "正常", tone: "live" },
    );
  });

  test("运行中盖过暂停与失败", () => {
    expect(
      statusOf(
        scriptTask("a", {
          running: true,
          lastRun: lastRunOf(run("r", { status: "failed" })),
        }),
      ).text,
    ).toBe("运行中");
  });
});

describe("sectionsOf", () => {
  const tasks = [
    scriptTask("ok-one", { lastRun: lastRunOf(run("r1")) }),
    scriptTask("bad", { lastRun: lastRunOf(run("r2", { status: "timeout" })) }),
    scriptTask("busy", { running: true }),
    scriptTask("off", { enabled: false, pausedReason: "user" }),
    sessionTask("news", { description: "每天看新闻" }),
  ];

  test("按 失败 / 运行中 / 正常 / 已暂停 分组，空组不出现", () => {
    expect(
      sectionsOf(tasks, "").map((s) => [s.name, s.items.map((t) => t.name)]),
    ).toEqual([
      ["失败", ["bad"]],
      ["运行中", ["busy"]],
      ["正常", ["ok-one", "news"]],
      ["已暂停", ["off"]],
    ]);
    expect(sectionsOf([], "")).toEqual([]);
  });

  test("搜索看名称、描述与触发的人话，不分大小写", () => {
    expect(sectionsOf(tasks, "BAD").flatMap((s) => s.items)).toHaveLength(1);
    expect(
      sectionsOf(tasks, "看新闻").flatMap((s) => s.items.map((t) => t.name)),
    ).toEqual(["news"]);
    expect(sectionsOf(tasks, "每天 08").flatMap((s) => s.items)).toHaveLength(
      5,
    );
    expect(sectionsOf(tasks, "没有这个")).toEqual([]);
  });
});

test("whenText：周期任务按自己的时区写，一次性任务按浏览器所在时区", () => {
  const iso = "2026-11-22T00:00:00.000Z";
  expect(
    whenText(
      { schedule: { cron: "0 8 * * *", timezone: "Asia/Shanghai" } },
      iso,
    ),
  ).toBe("2026-11-22 08:00");
  expect(
    whenText({ schedule: { cron: "0 8 * * *", timezone: "UTC" } }, iso),
  ).toBe("2026-11-22 00:00");
  expect(
    whenText(
      { schedule: { cron: "0 0 * * *", timezone: "America/New_York" } },
      iso,
    ),
  ).toBe("2026-11-21 19:00");
  expect(whenText({ schedule: { at: iso } }, iso)).toBe(fmtDateTime(iso));
});

test("durationText", () => {
  const at = (s: number) =>
    new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  expect(durationText({ startedAt: at(0), endedAt: null })).toBe("");
  expect(durationText({ startedAt: at(0), endedAt: at(5) })).toBe("5 秒");
  expect(durationText({ startedAt: at(0), endedAt: at(123) })).toBe(
    "2 分 3 秒",
  );
  expect(durationText({ startedAt: at(0), endedAt: at(3 * 3600 + 120) })).toBe(
    "3 小时 2 分",
  );
});

describe("patchOf：只发有变化的部分", () => {
  test("没改什么 = 空补丁", () => {
    for (const t of [scriptTask("a"), sessionTask("b"), wakeTask("c")])
      expect(patchOf(t, editableOf(t))).toEqual({});
  });

  test("基本与策略字段直接带；名称去掉首尾空白", () => {
    const t = scriptTask("a");
    expect(
      patchOf(t, {
        ...editableOf(t),
        name: " b ",
        description: "d",
        notify: "done",
        catchUp: "once",
      }),
    ).toEqual({ name: "b", description: "d", notify: "done", catchUp: "once" });
  });

  test("触发：改了 cron 或时区才带 schedule；切到一次性给 at", () => {
    const t = scriptTask("a");
    expect(patchOf(t, { ...editableOf(t), cron: "*/5 * * * *" })).toEqual({
      schedule: { cron: "*/5 * * * *", timezone: "Asia/Shanghai" },
    });
    const once = patchOf(t, {
      ...editableOf(t),
      when: "at",
      at: "2030-01-02T03:04",
    });
    expect(once.schedule).toEqual({
      at: new Date("2030-01-02T03:04").toISOString(),
    });
  });

  test("交付：editableOf 读出目标与方式；改了就带完整 spec，清空发 null；新建只在选了会话时才带 deliver", () => {
    const t = scriptTask("w", {
      spec: {
        host: "local",
        command: "echo hi",
        args: [],
        env: [],
        cwd: null,
        timeoutSec: 600,
        deliver: { sessionId: "s1", mode: "wake" },
      },
    });
    const d = editableOf(t);
    expect(d.deliverTo).toBe("s1");
    expect(d.deliverMode).toBe("wake");
    expect(patchOf(t, d)).toEqual({});
    expect(patchOf(t, { ...d, deliverMode: "notice" })).toMatchObject({
      spec: { deliver: { sessionId: "s1", mode: "notice" } },
    });
    expect(patchOf(t, { ...d, deliverTo: "" })).toMatchObject({
      spec: { deliver: null },
    });
    const fresh = { ...blankEditable("local", ""), name: "n", command: "x" };
    const plain = newTaskOf("script", fresh);
    expect("deliver" in plain.spec).toBe(false);
    expect(
      newTaskOf("script", { ...fresh, deliverTo: "s9" }).spec,
    ).toMatchObject({ deliver: { sessionId: "s9", mode: "notice" } });
  });

  test("交付目标的下拉项：最近更新的在前，用展示标题（不是 name）并带编号，最多 max 个", () => {
    const list = deliverTargets(
      [
        {
          id: "a",
          title: "旧",
          no: "#0001",
          updatedAt: "2026-11-01T00:00:00.000Z",
        },
        {
          id: "b",
          title: "偏振片的作用是什么?",
          no: "#0002",
          updatedAt: "2026-11-03T00:00:00.000Z",
        },
        {
          id: "c",
          title: "新对话",
          no: null,
          updatedAt: "2026-11-02T00:00:00.000Z",
        },
      ],
      2,
    );
    expect(list.map((x) => x.id)).toEqual(["b", "c"]);
    expect(list[0]?.name.startsWith("偏振片的作用是什么? #0002 · ")).toBe(true);
    // 没编号（还没进索引）就不写编号，也不留多余空格
    expect(list[1]?.name.startsWith("新对话 · ")).toBe(true);
  });

  test("脚本：spec 整个替换，没动的项（env）沿用；参数按行拆、空行丢掉，目录留空 = null", () => {
    const t = scriptTask("a", {
      spec: {
        host: "local",
        command: "echo hi",
        args: [],
        env: [{ key: "K", value: "v" }],
        cwd: "/srv",
        timeoutSec: 600,
        deliver: null,
      },
    });
    expect(
      patchOf(t, {
        ...editableOf(t),
        command: " ls ",
        args: "-l\n\n -a ",
        cwd: "",
        timeout: "30",
        host: "gpu",
      }),
    ).toEqual({
      spec: {
        host: "gpu",
        command: "ls",
        args: ["-l", "-a"],
        env: [{ key: "K", value: "v" }],
        cwd: null,
        timeoutSec: 30,
        deliver: null,
      },
    });
  });

  test("会话：改提示词带完整 spec，档位只改配置里的 permissionTier；换工作区带 workspaceId，清空是 null", () => {
    const t = sessionTask("a");
    const d = editableOf(t);
    expect(patchOf(t, { ...d, prompt: "新的", tier: "rules" })).toEqual({
      spec: {
        ...t.spec,
        prompt: "新的",
        config: {
          ...(t.spec as { config: object }).config,
          permissionTier: "rules",
        },
      },
    });
    expect(patchOf(t, { ...d, workspaceId: "w2" })).toEqual({
      workspaceId: "w2",
    });
    expect(patchOf(t, { ...d, workspaceId: "" })).toEqual({
      workspaceId: null,
    });
  });

  test("唤醒：只能改提示词，目标沿用", () => {
    const t = wakeTask("a");
    expect(patchOf(t, { ...editableOf(t), prompt: "改了" })).toEqual({
      spec: { targetSessionId: "s1", prompt: "改了" },
    });
  });
});

describe("problemOf", () => {
  const ok = {
    ...blankEditable("local", "w1"),
    name: "n",
    command: "x",
    prompt: "p",
  };

  test("放行合法的草稿", () => {
    for (const kind of ["script", "session", "wake"] as const)
      expect(problemOf(kind, ok)).toBeNull();
  });

  test("名称、触发、内容、数字范围", () => {
    expect(problemOf("script", { ...ok, name: "  " })).toMatch("名称");
    expect(problemOf("script", { ...ok, name: "x".repeat(65) })).toMatch("64");
    expect(problemOf("script", { ...ok, cron: " " })).toMatch("cron");
    expect(problemOf("script", { ...ok, when: "at", at: "" })).toMatch("时间");
    expect(problemOf("script", { ...ok, command: " " })).toMatch("命令");
    expect(problemOf("script", { ...ok, timeout: "0" })).toMatch("超时");
    expect(problemOf("script", { ...ok, timeout: "1.5" })).toMatch("超时");
    expect(problemOf("script", { ...ok, timeout: "21601" })).toMatch("超时");
    expect(problemOf("session", { ...ok, prompt: " " })).toMatch("提示词");
    expect(problemOf("session", { ...ok, maxMinutes: "1441" })).toMatch("分钟");
    // 唤醒类没有最长运行
    expect(problemOf("wake", { ...ok, maxMinutes: "abc" })).toBeNull();
  });
});

describe("newTaskOf", () => {
  const d = {
    ...blankEditable("gpu", "w2"),
    name: " backup ",
    command: " tar ",
    args: "a\nb",
    prompt: "做事",
  };

  test("脚本：时区留空不发，目录留空不发", () => {
    expect(newTaskOf("script", d)).toEqual({
      kind: "script",
      name: "backup",
      description: "",
      schedule: { cron: "0 8 * * *" },
      notify: "failure",
      catchUp: "none",
      spec: { host: "gpu", command: "tar", args: ["a", "b"], timeoutSec: 600 },
    });
  });

  test("会话：带工作区与档位，配置跟随默认；没选工作区就不发", () => {
    expect(
      newTaskOf("session", { ...d, timezone: "UTC", tier: "rules" }),
    ).toEqual({
      kind: "session",
      name: "backup",
      description: "",
      schedule: { cron: "0 8 * * *", timezone: "UTC" },
      notify: "failure",
      catchUp: "none",
      workspaceId: "w2",
      spec: {
        prompt: "做事",
        config: {
          model: { mode: "follow-default" },
          capabilities: null,
          permissionTier: "rules",
        },
        maxMinutes: 30,
      },
    });
    expect(newTaskOf("session", { ...d, workspaceId: "" })).not.toHaveProperty(
      "workspaceId",
    );
  });
});

test("adjustDraft 写明任务名与要用的工具，末尾留给用户接着写", () => {
  const text = adjustDraft({ name: "daily news", kind: "session" });
  expect(text).toContain('"daily news"');
  expect(text).toContain("task_list");
  expect(text).toContain("task_update");
  expect(text.endsWith("What I want changed: ")).toBe(true);
});
