// 定时任务与运行记录的落库：三种 kind 的 spec 各自读出、重名、调度查询与运行记录的保留。
import { expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import type {
  ScriptSpec,
  SessionSpec,
  TaskRecord,
  TaskRun,
  WakeSpec,
} from "../schedule/types.js";
import { type Db, openDatabase } from "./db.js";
import { type NewRun, type NewTask, TaskStore } from "./tasks.js";

const setup = () => {
  const db: Db = openDatabase(makeTmpDir("yuanshu-tasks-"));
  return { db, store: new TaskStore(db) };
};

const base = {
  description: "",
  schedule: { cron: "0 9 * * *", timezone: "Asia/Shanghai" },
  enabled: true,
  pausedReason: null,
  app: null,
  notify: "failure",
  catchUp: "none",
  nextAt: "2026-03-01T01:00:00.000Z",
  origin: { by: "user" },
  workspaceId: "w1",
} as const;

const scriptSpec: ScriptSpec = {
  host: "server",
  command: "curl",
  args: ["-s", "https://example.com"],
  env: [
    { key: "PLAIN", value: "x" },
    { key: "TOKEN", secretId: "secret-1", prefix: "Bearer " },
  ],
  cwd: "/tmp",
  timeoutSec: 600,
  deliver: null,
};

const sessionSpec: SessionSpec = {
  prompt: "collect the news",
  config: {
    model: { mode: "explicit", provider: "p", model: "m", reasoning: "high" },
    capabilities: null,
    permissionTier: "auto",
  },
  promptPresetId: null,
  modePresetIds: ["m1"],
  maxMinutes: 30,
};

const wakeSpec: WakeSpec = {
  targetSessionId: "s1",
  prompt: "look again",
};

// 覆盖项按各分支单独取：Partial<NewTask> 是分支的联合，铺开会把 kind 抹成联合类型。
type NewScript = Extract<NewTask, { kind: "script" }>;
type NewSession = Extract<NewTask, { kind: "session" }>;
type NewWake = Extract<NewTask, { kind: "wake" }>;

const newScript = (name: string, over: Partial<NewScript> = {}): NewTask => ({
  ...base,
  kind: "script",
  name,
  spec: scriptSpec,
  ...over,
});

const newSession = (name: string, over: Partial<NewSession> = {}): NewTask => ({
  ...base,
  kind: "session",
  name,
  spec: sessionSpec,
  ...over,
});

const newWake = (name: string, over: Partial<NewWake> = {}): NewTask => ({
  ...base,
  kind: "wake",
  name,
  spec: wakeSpec,
  ...over,
});

const newRun = (taskId: string, over: Partial<NewRun> = {}): NewRun => ({
  taskId,
  trigger: "schedule",
  dueAt: "2026-03-01T01:00:00.000Z",
  startedAt: "2026-03-01T01:00:01.000Z",
  endedAt: null,
  status: "running",
  sessionId: null,
  exitCode: null,
  logPath: null,
  summary: "",
  denials: [],
  ...over,
});

test("三种 kind 各创建并读回：JSON 列、布尔列与时间戳都对得上", () => {
  const { store } = setup();
  const script = store.create(newScript("backup"));
  const session = store.create(newSession("news"));
  const wake = store.create(newWake("nudge"));

  const fixed = { failures: 0, lastRunAt: null };
  expect(store.get(script.id)).toEqual({
    ...base,
    ...fixed,
    id: script.id,
    name: "backup",
    kind: "script",
    spec: scriptSpec,
    createdAt: script.createdAt,
    updatedAt: script.updatedAt,
  });
  expect(store.get(session.id)).toEqual({
    ...base,
    ...fixed,
    id: session.id,
    name: "news",
    kind: "session",
    spec: sessionSpec,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  });
  expect(store.get(wake.id)).toEqual({
    ...base,
    ...fixed,
    id: wake.id,
    name: "nudge",
    kind: "wake",
    spec: wakeSpec,
    createdAt: wake.createdAt,
    updatedAt: wake.updatedAt,
  });
  expect(store.get("nope")).toBeUndefined();
});

test("名称在全部任务里大小写不敏感地唯一：重名抛 name_exists 409", () => {
  const { store } = setup();
  store.create(newScript("Backup"));
  expect(() => store.create(newSession("backup"))).toThrow(/already exists/);
  try {
    store.create(newSession("backup"));
  } catch (err) {
    expect(err).toMatchObject({ code: "name_exists", status: 409 });
  }
  expect(store.getByName("BACKUP")?.kind).toBe("script");
  expect(store.getByName("nope")).toBeUndefined();
});

test("list 按名称不分大小写排序", () => {
  const { store } = setup();
  store.create(newScript("beta"));
  store.create(newScript("Alpha"));
  store.create(newScript("gamma"));
  expect(store.list().map((t) => t.name)).toEqual(["Alpha", "beta", "gamma"]);
});

test("patch：只改给了的字段并更新 updated_at；改名重名同样 409", () => {
  const { store } = setup();
  const a = store.create(newScript("a"));
  const b = store.create(newScript("b"));
  const before = store.get(a.id) as TaskRecord;
  const nextAt = "2026-04-01T01:00:00.000Z";
  const patched = store.patch(a.id, {
    description: "changed",
    enabled: false,
    pausedReason: "user",
    nextAt,
  }) as TaskRecord;

  expect(patched).toEqual({
    ...before,
    description: "changed",
    enabled: false,
    pausedReason: "user",
    nextAt,
    updatedAt: patched.updatedAt,
  });
  expect(patched.updatedAt >= before.updatedAt).toBe(true);
  expect(patched.name).toBe("a");
  expect(patched.spec).toEqual(scriptSpec);
  expect(patched.schedule).toEqual(base.schedule);

  expect(() => store.patch(a.id, { name: "B" })).toThrow(/already exists/);
  expect(() => store.patch(b.id, { name: "A" })).toThrow(/already exists/);
  expect(store.patch("nope", { name: "x" })).toBeUndefined();
  expect(store.get(a.id)?.name).toBe("a");
});

test("spec 与 kind 不匹配抛错", () => {
  const { store } = setup();
  const script = store.create(newScript("s"));
  expect(() => store.patch(script.id, { spec: wakeSpec })).toThrow(
    /does not match task kind 'script'/,
  );
  expect(() => store.patch(script.id, { spec: sessionSpec })).toThrow(
    /does not match/,
  );
  expect(store.patch(script.id, { spec: scriptSpec })?.spec).toEqual(
    scriptSpec,
  );
});

test("due 与 earliestNextAt 只看启用的任务，due 按 next_at 升序", () => {
  const { store } = setup();
  const late = store.create(
    newScript("late", { nextAt: "2026-03-02T00:00:00.000Z" }),
  );
  const early = store.create(
    newScript("early", { nextAt: "2026-03-01T00:00:00.000Z" }),
  );
  const off = store.create(
    newScript("off", { enabled: false, nextAt: "2026-02-01T00:00:00.000Z" }),
  );
  store.create(newScript("never", { nextAt: null }));

  expect(store.due("2026-03-01T12:00:00.000Z").map((t) => t.id)).toEqual([
    early.id,
  ]);
  expect(store.due("2026-03-02T00:00:00.000Z").map((t) => t.id)).toEqual([
    early.id,
    late.id,
  ]);
  expect(store.due("2026-02-28T00:00:00.000Z")).toEqual([]);
  expect(store.earliestNextAt()).toBe("2026-03-01T00:00:00.000Z");

  store.patch(early.id, { enabled: false });
  store.patch(off.id, { enabled: true });
  expect(store.earliestNextAt()).toBe("2026-02-01T00:00:00.000Z");
  store.patch(off.id, { enabled: false });
  expect(store.earliestNextAt()).toBe(late.nextAt);
  store.patch(late.id, { enabled: false });
  expect(store.earliestNextAt()).toBeNull();
});

test("forWorkspace 与 forTarget 各按自己的条件筛", () => {
  const { store } = setup();
  const mine = store.create(newWake("mine", { workspaceId: "w1" }));
  const other = store.create(newSession("other", { workspaceId: "w2" }));
  const wakeElsewhere = store.create(
    newWake("elsewhere", { workspaceId: "w2" }),
  );
  store.create(newScript("plain", { workspaceId: null }));

  expect(store.forWorkspace("w1").map((t) => t.id)).toEqual([mine.id]);
  expect(store.forWorkspace("w2").map((t) => t.id)).toEqual([
    wakeElsewhere.id,
    other.id,
  ]);
  expect(store.forWorkspace("w9")).toEqual([]);

  expect(store.forTarget("s1").map((t) => t.id)).toEqual([
    wakeElsewhere.id,
    mine.id,
  ]);
  expect(store.forTarget("s2")).toEqual([]);
});

test("referencesSecret：script 任务的 env 里引用了才算", () => {
  const { store } = setup();
  expect(store.referencesSecret("secret-1")).toBe(false);
  store.create(newScript("with-secret"));
  store.create(newSession("session"));
  expect(store.referencesSecret("secret-1")).toBe(true);
  expect(store.referencesSecret("secret-2")).toBe(false);

  const plain = store.create(
    newScript("plain-env", {
      spec: { ...scriptSpec, env: [{ key: "A", value: "1" }] },
    }),
  );
  store.remove(plain.id);
  expect(store.referencesSecret("secret-1")).toBe(true);
  store.remove(store.getByName("with-secret")?.id as string);
  expect(store.referencesSecret("secret-1")).toBe(false);
});

test("删任务级联删运行记录", () => {
  const { store } = setup();
  const t = store.create(newScript("a"));
  const keep = store.create(newScript("b"));
  const run = store.addRun(newRun(t.id));
  const other = store.addRun(newRun(keep.id));
  expect(store.remove(t.id)).toBe(true);
  expect(store.remove(t.id)).toBe(false);
  expect(store.getRun(run.id)).toBeUndefined();
  expect(store.getRun(other.id)?.taskId).toBe(keep.id);
  expect(store.listRuns(t.id)).toEqual([]);
});

test("addRun / patchRun / listRuns：顺序、limit、只改给了的字段", () => {
  const { store } = setup();
  const t = store.create(newScript("a"));
  const first = store.addRun(
    newRun(t.id, { startedAt: "2026-03-01T01:00:01.000Z" }),
  );
  const second = store.addRun(
    newRun(t.id, {
      startedAt: "2026-03-02T01:00:01.000Z",
      trigger: "manual",
      dueAt: "2026-03-02T01:00:00.000Z",
    }),
  );
  const third = store.addRun(
    newRun(t.id, {
      startedAt: "2026-03-03T01:00:01.000Z",
      trigger: "catch_up",
    }),
  );

  expect(store.listRuns(t.id).map((r) => r.id)).toEqual([
    third.id,
    second.id,
    first.id,
  ]);
  expect(store.listRuns(t.id, 2).map((r) => r.id)).toEqual([
    third.id,
    second.id,
  ]);
  expect(store.getRun(first.id)).toEqual(first);
  expect(store.getRun("nope")).toBeUndefined();

  const patched = store.patchRun(first.id, {
    status: "succeeded",
    endedAt: "2026-03-01T01:02:00.000Z",
    exitCode: 0,
    logPath: "/tmp/run.log",
    summary: "ok",
    denials: [{ tool: "bash", summary: "rm", reason: "no", appeal: "denied" }],
  }) as TaskRun;
  expect(patched).toEqual({
    ...first,
    status: "succeeded",
    endedAt: "2026-03-01T01:02:00.000Z",
    exitCode: 0,
    logPath: "/tmp/run.log",
    summary: "ok",
    denials: [{ tool: "bash", summary: "rm", reason: "no", appeal: "denied" }],
  });
  expect(patched.trigger).toBe("schedule");
  expect(store.patchRun("nope", { status: "failed" })).toBeUndefined();
});

test("runningRuns / interruptRunning / runOfSession", () => {
  const { store } = setup();
  const t = store.create(newSession("a"));
  const running = store.addRun(newRun(t.id, { sessionId: "sess-1" }));
  const done = store.addRun(
    newRun(t.id, { status: "succeeded", endedAt: "2026-03-01T01:05:00.000Z" }),
  );

  expect(store.runningRuns().map((r) => r.id)).toEqual([running.id]);
  expect(store.runOfSession("sess-1")?.id).toBe(running.id);
  expect(store.runOfSession("nope")).toBeUndefined();

  expect(store.interruptRunning("2026-03-01T02:00:00.000Z")).toBe(1);
  expect(store.interruptRunning("2026-03-01T02:00:00.000Z")).toBe(0);
  expect(store.getRun(running.id)).toMatchObject({
    status: "interrupted",
    endedAt: "2026-03-01T02:00:00.000Z",
  });
  expect(store.getRun(done.id)?.status).toBe("succeeded");
  expect(store.runningRuns()).toEqual([]);
});

test("pruneRuns：返回被删的那些，保留最新的 N 条", () => {
  const { store } = setup();
  const t = store.create(newScript("a"));
  const ids = [1, 2, 3, 4, 5].map(
    (n) =>
      store.addRun(newRun(t.id, { startedAt: `2026-03-0${n}T01:00:00.000Z` }))
        .id,
  );
  const dropped = store.pruneRuns(t.id, 2);
  expect(dropped.map((r) => r.id)).toEqual([
    ids[2] as string,
    ids[1] as string,
    ids[0] as string,
  ]);
  expect(store.listRuns(t.id).map((r) => r.id)).toEqual([
    ids[4] as string,
    ids[3] as string,
  ]);
  expect(store.pruneRuns(t.id, 5)).toEqual([]);
  expect(store.listRuns(t.id)).toHaveLength(2);
});
