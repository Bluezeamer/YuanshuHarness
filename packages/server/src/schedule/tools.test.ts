// 任务工具：参数换成任务、批准卡片、自唤醒免批准与上限、校验报错、列表与详情、改删跑。
import { describe, expect, test } from "vitest";
import { serviceKit } from "../../test/support/task-service.js";
import type { PromptResult, PromptSpec } from "../session/prompts.js";
import { parseNewTask } from "./input.js";
import { ALARM_MAX, type TaskCaller, taskToolsExtension } from "./tools.js";

const CALLER: TaskCaller = {
  sessionId: "s1",
  workspaceId: "w1",
  config: {
    model: { mode: "explicit", provider: "p", model: "m", reasoning: "low" },
    capabilities: ["tool:read", "unit:automation"],
    permissionTier: "full",
  },
  promptPresetId: "agent-1",
  modePresetIds: ["mode-1"],
};

function setup(
  o: {
    answer?: PromptResult;
    auto?: boolean;
    caller?: Partial<TaskCaller>;
  } = {},
) {
  const kit = serviceKit({ sessionAlive: (id) => id === "s1" || id === "s2" });
  const asked: PromptSpec[] = [];
  const reply = { answer: o.answer };
  const audits: { op: string; summary: string; ok: boolean }[] = [];
  const tools: Record<string, (p: object) => Promise<string>> = {};
  taskToolsExtension({
    service: () => kit.service,
    ask: async (spec) => {
      asked.push(spec);
      return reply.answer ?? { outcome: "answered", optionId: "allow" };
    },
    auto: () => o.auto ?? false,
    audit: (r) => audits.push(r),
    caller: () => ({ ...CALLER, ...o.caller }),
    resolveHost: (label) => {
      if (label === "server") return "local";
      if (label === "h1") return "h1";
      throw new Error(`Unknown host "${label}".`);
    },
    names: {
      host: (id) => (id === "local" ? "server" : id),
      session: (id) => (id === "s1" ? "本会话" : id),
    },
  })({
    registerTool: (def: { name: string; execute: unknown }) => {
      tools[def.name] = async (p) =>
        (
          (await (def.execute as (...a: unknown[]) => Promise<never>)(
            "id",
            p,
          )) as { content: { text: string }[] }
        ).content[0]?.text ?? "";
    },
  } as never);
  return { ...kit, tools, asked, audits, reply };
}

const script = {
  kind: "script",
  name: "backup",
  cron: "0 3 * * *",
  timezone: "UTC",
  command: "tar czf b.tgz docs",
};

describe("task_create", () => {
  test("先问用户：卡片写明类型、触发、未来 3 次与命令；批准后建好，来源是这个会话，server 存成本机", async () => {
    const x = setup();
    const out = await x.tools.task_create?.(script);
    expect(out).toContain('Created script task "backup"');
    expect(x.asked).toHaveLength(1);
    const card = x.asked[0] as PromptSpec;
    expect(card.title).toBe("创建定时任务「backup」？");
    expect(card.body).toContain("每天 03:00（UTC）");
    expect(card.body).toContain("接下来：");
    expect(card.body).toContain("命令：tar czf b.tgz docs");
    expect(card.body).toContain("主机：server");
    expect(card.body).toContain("命令现在批准一次");
    const task = x.tasks.getByName("backup");
    expect(task).toMatchObject({
      origin: { by: "agent", sessionId: "s1" },
      spec: { host: "local", timeoutSec: 600 },
    });
    expect(x.audits).toEqual([
      { op: "task_create", summary: "task_create: backup (script)", ok: true },
    ]);
  });

  test("用户拒绝：什么都没建，带上他写的话；超时与撤销各有说法", async () => {
    const x = setup({
      answer: { outcome: "answered", optionId: "deny", text: "太频繁了" },
    });
    expect(await x.tools.task_create?.(script)).toContain(
      "They wrote: 太频繁了",
    );
    expect(x.tasks.list()).toEqual([]);
    expect(x.audits[0]).toMatchObject({ op: "task_create", ok: false });
    const t = setup({ answer: { outcome: "timeout" } });
    expect(await t.tools.task_create?.(script)).toContain("did not answer");
    const c = setup({ answer: { outcome: "cancelled" } });
    expect(await c.tools.task_create?.(script)).toContain("cancelled");
  });

  test("完全允许档或工具规则放行（auto）：不问", async () => {
    const x = setup({ auto: true });
    await x.tools.task_create?.(script);
    expect(x.asked).toHaveLength(0);
    expect(x.tasks.getByName("backup")).toBeDefined();
  });

  test("会话任务：配置取调用会话的快照（模型、能力、预设、工作区），档位固定 auto；卡片写明无人值守", async () => {
    const x = setup();
    await x.tools.task_create?.({
      kind: "session",
      name: "news",
      cron: "0 8 * * *",
      timezone: "UTC",
      prompt: "summarize",
    });
    expect(x.tasks.getByName("news")).toMatchObject({
      workspaceId: "w1",
      spec: {
        prompt: "summarize",
        promptPresetId: "agent-1",
        modePresetIds: ["mode-1"],
        config: {
          model: { mode: "explicit", model: "m" },
          capabilities: ["tool:read", "unit:automation"],
          permissionTier: "auto",
        },
      },
    });
    expect(x.asked[0]?.body).toContain("无人值守");
  });

  test("唤醒任务：目标就是调用会话；周期性的要批准，一次性的自唤醒（闹钟）不问", async () => {
    const x = setup();
    await x.tools.task_create?.({
      kind: "wake",
      name: "nudge",
      cron: "0 9 * * *",
      timezone: "UTC",
      prompt: "look again",
    });
    expect(x.asked).toHaveLength(1);
    expect(x.tasks.getByName("nudge")?.spec).toMatchObject({
      targetSessionId: "s1",
    });
    const out = await x.tools.task_create?.({
      kind: "wake",
      name: "alarm",
      after: "2h",
      prompt: "check the build",
    });
    expect(out).toContain('Created wake task "alarm"');
    expect(x.asked).toHaveLength(1);
  });

  test(`自唤醒每个会话最多 ${ALARM_MAX} 个待触发；别的会话与用户在界面里建的不占名额`, async () => {
    const x = setup();
    for (let i = 0; i < ALARM_MAX; i++)
      await x.tools.task_create?.({
        kind: "wake",
        name: `a${i}`,
        after: "2h",
        prompt: "p",
      });
    const sixth = await x.tools.task_create?.({
      kind: "wake",
      name: "a-more",
      after: "2h",
      prompt: "p",
    });
    expect(sixth).toContain(`already has ${ALARM_MAX} pending wake-ups`);
    expect(x.tasks.getByName("a-more")).toBeUndefined();
    // 删掉一个就又有名额
    await x.tools.task_delete?.({ name: "a0" });
    expect(
      await x.tools.task_create?.({
        kind: "wake",
        name: "a-more",
        after: "2h",
        prompt: "p",
      }),
    ).toContain("Created");
  });

  test("用户在界面里建的唤醒不占自唤醒的名额", async () => {
    const x = setup();
    for (let i = 0; i < ALARM_MAX; i++)
      x.service.create(
        parseNewTask({
          kind: "wake",
          name: `ui${i}`,
          schedule: { after: "2h" },
          spec: { targetSessionId: "s1", prompt: "p" },
        }),
        { by: "user" },
      );
    expect(
      await x.tools.task_create?.({
        kind: "wake",
        name: "mine",
        after: "2h",
        prompt: "p",
      }),
    ).toContain("Created");
  });

  test("参数写错先点名，不弹卡片：缺什么、不适用什么、触发要恰好一个、主机不认识", async () => {
    const x = setup();
    const say = (p: object) => x.tools.task_create?.(p) as Promise<string>;
    expect(
      await say({ kind: "session", name: "a", cron: "0 8 * * *" }),
    ).toContain("kind=session requires prompt");
    expect(
      await say({
        kind: "session",
        name: "a",
        cron: "0 8 * * *",
        prompt: "p",
        command: "ls",
        cwd: "/",
      }),
    ).toContain("command, cwd only apply to kind=script");
    expect(
      await say({
        kind: "script",
        name: "a",
        cron: "0 8 * * *",
        command: "ls",
        prompt: "p",
      }),
    ).toContain("prompt is not used by kind=script");
    expect(
      await say({ kind: "script", name: "a", cron: "0 8 * * *" }),
    ).toContain("kind=script requires command");
    expect(await say({ kind: "script", name: "a", command: "ls" })).toContain(
      "exactly one of cron, at and after",
    );
    expect(await say({ ...script, name: "a", host: "nowhere" })).toContain(
      'Unknown host "nowhere"',
    );
    expect(await say({ ...script, name: "a", after: "2h" })).toContain(
      "exactly one",
    );
    expect(await say({ name: "a" })).toContain("kind is required");
    expect(x.asked).toHaveLength(0);
  });

  test("会话与唤醒任务触发太密：报错里带上「改用后台任务等回调」的指引；脚本不受限", async () => {
    const x = setup();
    const out = await x.tools.task_create?.({
      kind: "session",
      name: "fast",
      cron: "* * * * *",
      prompt: "p",
    });
    expect(out).toContain("minimum interval");
    expect(out).toContain("job_start");
    expect(
      await x.tools.task_create?.({
        kind: "wake",
        name: "soon",
        after: "2m",
        prompt: "p",
      }),
    ).toContain("job_remind");
    expect(
      await x.tools.task_create?.({
        ...script,
        name: "fast-script",
        cron: "* * * * *",
      }),
    ).toContain("Created");
    expect(x.asked).toHaveLength(1);
  });

  test("重名：批准之前就报错，不打扰用户", async () => {
    const x = setup();
    await x.tools.task_create?.(script);
    x.asked.length = 0;
    expect(
      await x.tools.task_create?.({ ...script, name: "BACKUP" }),
    ).toContain("already exists");
    expect(x.asked).toHaveLength(0);
  });
});

describe("任务挂靠应用", () => {
  test("创建：卡片写明应用，任务记下挂靠；应用不存在、唤醒任务挂应用、脚本不在 server 上都在批准之前报错", async () => {
    const x = setup();
    expect(await x.tools.task_create?.({ ...script, app: "tech" })).toContain(
      "Created",
    );
    const card = x.asked[0] as PromptSpec;
    expect(card.body).toContain("应用：tech");
    expect(card.body).toContain("默认（应用目录）");
    expect(x.tasks.list()[0]?.app).toBe("tech");
    expect(await x.tools.task_list?.({ name: "backup" })).toContain(
      "App: tech",
    );
    expect(await x.tools.task_list?.({})).toContain("[script] app tech");

    x.asked.length = 0;
    expect(
      await x.tools.task_create?.({ ...script, name: "b", app: "nope" }),
    ).toContain('The app "nope" does not exist');
    expect(
      await x.tools.task_create?.({
        kind: "wake",
        name: "w",
        after: "2h",
        prompt: "p",
        app: "tech",
      }),
    ).toContain("wake task cannot belong to an app");
    expect(
      await x.tools.task_create?.({
        ...script,
        name: "c",
        host: "h1",
        app: "tech",
      }),
    ).toContain('runs on the host "server"');
    expect(x.asked).toHaveLength(0);
  });

  test("修改：换挂靠与取消挂靠（空串）都要批准，卡片写前后对比", async () => {
    const x = setup();
    await x.tools.task_create?.(script);
    x.asked.length = 0;
    expect(
      await x.tools.task_update?.({ name: "backup", app: "tech" }),
    ).toContain("Updated");
    expect((x.asked[0] as PromptSpec).body).toContain("应用：不挂应用 → tech");
    expect(x.tasks.list()[0]?.app).toBe("tech");
    expect(await x.tools.task_update?.({ name: "backup", app: "" })).toContain(
      "Updated",
    );
    expect((x.asked[1] as PromptSpec).body).toContain("应用：tech → 不挂应用");
    expect(x.tasks.list()[0]?.app).toBeNull();
  });
});

describe("task_list", () => {
  test("没有任务；列表一行一个；按名字看详情（设置、近期运行、被拒动作）", async () => {
    const x = setup({ auto: true });
    expect(await x.tools.task_list?.({})).toBe("No scheduled tasks.");
    await x.tools.task_create?.(script);
    const task = x.tasks.getByName("backup");
    const run = x.tasks.addRun({
      taskId: task?.id as string,
      trigger: "schedule",
      dueAt: "2026-03-01T03:00:00.000Z",
      startedAt: "2026-03-01T03:00:00.000Z",
      endedAt: "2026-03-01T03:00:01.000Z",
      status: "failed",
      sessionId: null,
      exitCode: 2,
      logPath: null,
      summary: "tar: no such file",
      denials: [
        {
          tool: "bash",
          summary: "rm -rf x",
          reason: "destructive",
          appeal: "denied",
        },
      ],
    });
    expect(run.id).toBeDefined();
    expect(await x.tools.task_list?.({})).toMatch(
      /^- backup \[script\] cron "0 3 \* \* \*" \(UTC\) · active · next .+ · never fired$/,
    );
    const detail = (await x.tools.task_list?.({ name: "Backup" })) as string;
    expect(detail).toContain('Task "backup" [script]');
    expect(detail).toContain("Command: tar czf b.tgz docs");
    expect(detail).toContain("Host: server");
    expect(detail).toContain("failed: tar: no such file");
    expect(detail).toContain(
      "refused: bash rm -rf x — destructive (appeal: denied)",
    );
    expect(await x.tools.task_list?.({ name: "nope" })).toContain(
      'No task named "nope"',
    );
  });
});

describe("task_update", () => {
  const make = async (x: ReturnType<typeof setup>) => {
    await x.tools.task_create?.(script);
    x.asked.length = 0;
  };

  test("卡片逐项写前后对比；批准后改好；spec 里没给的字段保持不变", async () => {
    const x = setup();
    await make(x);
    const out = await x.tools.task_update?.({
      name: "backup",
      rename_to: "nightly",
      cron: "30 4 * * *",
      timezone: "UTC",
      command: "tar czf c.tgz docs",
      notify: "done",
    });
    expect(out).toContain('Updated task "nightly"');
    const card = x.asked[0] as PromptSpec;
    expect(card.title).toBe("修改定时任务「backup」？");
    expect(card.body).toContain("名称：backup → nightly");
    expect(card.body).toContain("触发：每天 03:00（UTC） → 每天 04:30（UTC）");
    expect(card.body).toContain(
      "推送：失败、超时或有动作被拒时推送 → 每次运行结束都推送",
    );
    expect(card.body).toContain("命令：tar czf c.tgz docs");
    expect(x.tasks.getByName("nightly")).toMatchObject({
      notify: "done",
      schedule: { cron: "30 4 * * *", timezone: "UTC" },
      spec: { command: "tar czf c.tgz docs", host: "local", timeoutSec: 600 },
    });
  });

  test("只给 timezone：沿用现有的 cron；暂停与继续", async () => {
    const x = setup();
    await make(x);
    await x.tools.task_update?.({ name: "backup", timezone: "Asia/Shanghai" });
    expect(x.tasks.getByName("backup")?.schedule).toEqual({
      cron: "0 3 * * *",
      timezone: "Asia/Shanghai",
    });
    await x.tools.task_update?.({ name: "backup", enabled: false });
    expect(x.asked.at(-1)?.body).toContain("暂停任务");
    expect(x.tasks.getByName("backup")).toMatchObject({
      enabled: false,
      pausedReason: "user",
    });
    expect(
      await x.tools.task_update?.({ name: "backup", enabled: true }),
    ).toContain("Next run:");
  });

  test("没给任何字段、不适用的字段、时间太密、重名、不存在：都在问用户之前报错", async () => {
    const x = setup();
    await make(x);
    const say = (p: object) => x.tools.task_update?.(p) as Promise<string>;
    expect(await say({ name: "backup" })).toContain("nothing to change");
    expect(await say({ name: "backup", prompt: "p" })).toContain(
      "prompt is not used",
    );
    expect(await say({ name: "nope", notify: "none" })).toContain(
      'No task named "nope"',
    );
    await x.tools.task_create?.({ ...script, name: "other" });
    x.asked.length = 0;
    expect(await say({ name: "backup", rename_to: "OTHER" })).toContain(
      "already exists",
    );
    expect(x.asked).toHaveLength(0);
  });

  test("自唤醒闹钟的修改免批准；改成周期性的就要批准", async () => {
    const x = setup();
    await x.tools.task_create?.({
      kind: "wake",
      name: "alarm",
      after: "2h",
      prompt: "p",
    });
    expect(
      await x.tools.task_update?.({ name: "alarm", prompt: "q" }),
    ).toContain("Updated");
    expect(x.asked).toHaveLength(0);
    await x.tools.task_update?.({
      name: "alarm",
      cron: "0 9 * * *",
      timezone: "UTC",
    });
    expect(x.asked).toHaveLength(1);
  });
});

describe("task_delete 与 task_run", () => {
  test("删除：卡片说明连带删什么，批准后删掉；正在运行的删不了", async () => {
    const x = setup();
    await x.tools.task_create?.(script);
    x.asked.length = 0;
    x.state.running = true;
    expect(await x.tools.task_delete?.({ name: "backup" })).toContain(
      "is running",
    );
    expect(x.asked[0]?.body).toContain("运行记录");
    x.state.running = false;
    expect(await x.tools.task_delete?.({ name: "backup" })).toContain(
      "Deleted",
    );
    expect(x.tasks.getByName("backup")).toBeUndefined();
  });

  test("自唤醒闹钟的删除与运行免批准；叫醒别的会话的一次性任务不算闹钟，要批准", async () => {
    const x = setup();
    await x.tools.task_create?.({
      kind: "wake",
      name: "alarm",
      after: "2h",
      prompt: "p",
    });
    expect(await x.tools.task_run?.({ name: "alarm" })).toContain(
      "Started a run",
    );
    expect(await x.tools.task_delete?.({ name: "alarm" })).toContain("Deleted");
    expect(x.asked).toHaveLength(0);
    x.service.create(
      parseNewTask({
        kind: "wake",
        name: "other",
        schedule: { after: "2h" },
        spec: { targetSessionId: "s2", prompt: "p" },
      }),
      { by: "user" },
    );
    await x.tools.task_delete?.({ name: "other" });
    expect(x.asked).toHaveLength(1);
  });

  test("拒绝删除：任务还在", async () => {
    const x = setup();
    await x.tools.task_create?.({
      kind: "wake",
      name: "w",
      cron: "0 9 * * *",
      timezone: "UTC",
      prompt: "p",
    });
    x.reply.answer = { outcome: "answered", optionId: "deny" };
    expect(await x.tools.task_delete?.({ name: "w" })).toContain("declined");
    expect(x.tasks.getByName("w")).toBeDefined();
  });

  test("立即运行：卡片写内容，批准后立刻返回运行编号；不存在的报错", async () => {
    const x = setup();
    await x.tools.task_create?.(script);
    x.asked.length = 0;
    const out = await x.tools.task_run?.({ name: "backup" });
    expect(out).toContain('Started a run of task "backup"');
    expect(x.asked[0]?.title).toBe("立即运行定时任务「backup」？");
    expect(x.asked[0]?.body).toContain("命令：tar czf b.tgz docs");
    expect(
      x.tasks.listRuns(x.tasks.getByName("backup")?.id as string),
    ).toHaveLength(1);
    expect(await x.tools.task_run?.({ name: "nope" })).toContain(
      "No task named",
    );
  });
});

describe("交付（deliver）", () => {
  test("创建：目标就是调用它的会话；卡片多一行交付；推送缺省告诉一声", async () => {
    const x = setup();
    expect(
      await x.tools.task_create?.({ ...script, deliver: "notice" }),
    ).toContain("Created");
    expect(x.tasks.getByName("backup")).toMatchObject({
      notify: "done",
      workspaceId: "w1",
      spec: { deliver: { sessionId: "s1", mode: "notice" } },
    });
    expect((x.asked[0] as PromptSpec).body).toContain(
      "交付：运行成功后把输出放进本会话（仅记录，不触发模型）",
    );
    expect(x.asked[0]?.body).toContain("推送：每次运行结束都推送");
    // 给了 notify 就不覆盖
    expect(
      await x.tools.task_create?.({
        ...script,
        name: "wake-mode",
        deliver: "wake",
        notify: "failure",
      }),
    ).toContain("Created");
    expect(x.tasks.getByName("wake-mode")).toMatchObject({
      notify: "failure",
      spec: { deliver: { sessionId: "s1", mode: "wake" } },
    });
    expect((x.asked[1] as PromptSpec).body).toContain(
      "交付：运行成功后把输出放进本会话，并让模型回应",
    );
    // 不给就是不交付
    expect(x.tasks.getByName("backup")?.spec).toBeDefined();
  });

  test("会话与唤醒任务不接受 deliver：在批准之前点名", async () => {
    const x = setup();
    expect(
      await x.tools.task_create?.({
        kind: "session",
        name: "news",
        cron: "0 8 * * *",
        timezone: "UTC",
        prompt: "p",
        deliver: "notice",
      }),
    ).toContain("deliver only apply to kind=script");
    expect(
      await x.tools.task_create?.({
        kind: "wake",
        name: "alarm",
        after: "2h",
        prompt: "p",
        deliver: "wake",
      }),
    ).toContain("deliver only apply to kind=script");
    expect(x.asked).toHaveLength(0);
    expect(x.tasks.list()).toEqual([]);
  });

  test("修改：off 清除、再给模式恢复；卡片写前后对比", async () => {
    const x = setup();
    await x.tools.task_create?.({ ...script, deliver: "notice" });
    x.asked.length = 0;
    expect(
      await x.tools.task_update?.({ name: "backup", deliver: "off" }),
    ).toContain("Updated");
    expect(x.tasks.getByName("backup")?.spec).toMatchObject({ deliver: null });
    expect((x.asked[0] as PromptSpec).body).toContain(
      "交付：运行成功后把输出放进本会话（仅记录，不触发模型） → 无",
    );
    expect(
      await x.tools.task_update?.({ name: "backup", deliver: "wake" }),
    ).toContain("Updated");
    expect(x.tasks.getByName("backup")?.spec).toMatchObject({
      deliver: { sessionId: "s1", mode: "wake" },
    });
    expect((x.asked[1] as PromptSpec).body).toContain(
      "交付：无 → 运行成功后把输出放进本会话，并让模型回应",
    );
    // 再给一次没变化就不写这一行
    await x.tools.task_update?.({ name: "backup", command: "echo hi" });
    expect((x.asked[2] as PromptSpec).body).not.toContain("交付：");
  });

  test("详情里写明交付目标", async () => {
    const x = setup();
    await x.tools.task_create?.({ ...script, deliver: "notice" });
    const detail = (await x.tools.task_list?.({ name: "backup" })) as string;
    expect(detail).toContain("Deliver: notice into session s1");
  });
});
