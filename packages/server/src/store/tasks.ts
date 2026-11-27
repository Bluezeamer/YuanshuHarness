import { uuidv7 } from "../id.js";
import { HttpError } from "../lib/http-error.js";
import type {
  CatchUp,
  Denial,
  NotifyMode,
  PauseReason,
  RunStatus,
  RunTrigger,
  ScriptSpec,
  SessionSpec,
  TaskKind,
  TaskOrigin,
  TaskRecord,
  TaskRun,
  TaskSchedule,
  WakeSpec,
} from "../schedule/types.js";
import type { Db } from "./db.js";

// 定时任务的落库（设计见 docs/model/schedule.md §2）：任务与它的运行记录两张表。
// 调度器只管到点触发，任务的可变状态都在这里。

/** 联合类型上的 Omit，保留判别联合各分支。 */
type DistributiveOmit<T, K extends keyof never> = T extends unknown
  ? Omit<T, K>
  : never;

/** 新建任务：id、failures、lastRunAt、时间戳由 store 填，其余由调用方给全。 */
export type NewTask = DistributiveOmit<
  TaskRecord,
  "id" | "failures" | "lastRunAt" | "createdAt" | "updatedAt"
>;

/** 可改的字段；kind 与 origin 创建后不变，spec 要与任务的 kind 匹配。 */
export interface TaskPatch {
  name?: string;
  description?: string;
  schedule?: TaskSchedule;
  enabled?: boolean;
  pausedReason?: PauseReason | null;
  app?: string | null;
  spec?: ScriptSpec | SessionSpec | WakeSpec;
  notify?: NotifyMode;
  catchUp?: CatchUp;
  nextAt?: string | null;
  lastRunAt?: string | null;
  failures?: number;
  workspaceId?: string | null;
}

export type NewRun = Omit<TaskRun, "id">;
export type RunPatch = Partial<
  Pick<
    TaskRun,
    | "endedAt"
    | "status"
    | "sessionId"
    | "exitCode"
    | "logPath"
    | "summary"
    | "denials"
  >
>;

type Row = {
  id: string;
  name: string;
  description: string;
  kind: string;
  schedule: string;
  enabled: number;
  paused_reason: string | null;
  app: string | null;
  spec: string;
  notify: string;
  catch_up: string;
  next_at: string | null;
  last_run_at: string | null;
  failures: number;
  origin: string;
  workspace_id: string | null;
  created_at: string;
  updated_at: string;
};

type RunRow = {
  id: string;
  task_id: string;
  trigger: string;
  due_at: string;
  started_at: string;
  ended_at: string | null;
  status: string;
  session_id: string | null;
  exit_code: number | null;
  log_path: string | null;
  summary: string;
  denials: string;
};

// spec 的形状由 kind 决定，读出来接回判别联合的相应分支。
const toTask = (r: Row): TaskRecord => {
  const base = {
    id: r.id,
    name: r.name,
    description: r.description,
    schedule: JSON.parse(r.schedule) as TaskSchedule,
    enabled: r.enabled === 1,
    pausedReason: r.paused_reason as PauseReason | null,
    app: r.app,
    notify: r.notify as NotifyMode,
    catchUp: r.catch_up as CatchUp,
    nextAt: r.next_at,
    lastRunAt: r.last_run_at,
    failures: r.failures,
    origin: JSON.parse(r.origin) as TaskOrigin,
    workspaceId: r.workspace_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  switch (r.kind as TaskKind) {
    case "script":
      return {
        ...base,
        kind: "script",
        spec: JSON.parse(r.spec) as ScriptSpec,
      };
    case "session":
      return {
        ...base,
        kind: "session",
        spec: JSON.parse(r.spec) as SessionSpec,
      };
    case "wake":
      return { ...base, kind: "wake", spec: JSON.parse(r.spec) as WakeSpec };
  }
};

const toRun = (r: RunRow): TaskRun => ({
  id: r.id,
  taskId: r.task_id,
  trigger: r.trigger as RunTrigger,
  dueAt: r.due_at,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  status: r.status as RunStatus,
  sessionId: r.session_id,
  exitCode: r.exit_code,
  logPath: r.log_path,
  summary: r.summary,
  denials: JSON.parse(r.denials) as Denial[],
});

const isUnique = (err: unknown) =>
  (err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE";

const nameExists = (name: string) =>
  new HttpError("name_exists", `A task named ${name} already exists.`, 409);

// spec 没有自己的判别字段，按各自的专有字段认形状。
const specKind = (spec: ScriptSpec | SessionSpec | WakeSpec): TaskKind => {
  if ("args" in spec) return "script";
  if ("targetSessionId" in spec) return "wake";
  return "session";
};

export class TaskStore {
  constructor(private readonly db: Db) {}

  create(t: NewTask): TaskRecord {
    const id = uuidv7();
    const now = new Date().toISOString();
    try {
      this.db
        .prepare(
          `INSERT INTO tasks (id, name, description, kind, schedule, enabled, paused_reason, app, spec,
             notify, catch_up, next_at, last_run_at, failures, origin, workspace_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?)`,
        )
        .run(
          id,
          t.name,
          t.description,
          t.kind,
          JSON.stringify(t.schedule),
          t.enabled ? 1 : 0,
          t.pausedReason,
          t.app,
          JSON.stringify(t.spec),
          t.notify,
          t.catchUp,
          t.nextAt,
          JSON.stringify(t.origin),
          t.workspaceId,
          now,
          now,
        );
    } catch (err) {
      if (isUnique(err)) throw nameExists(t.name);
      throw err;
    }
    return this.get(id) as TaskRecord;
  }

  get(id: string): TaskRecord | undefined {
    const r = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as
      | Row
      | undefined;
    return r && toTask(r);
  }

  /** 大小写不敏感。 */
  getByName(name: string): TaskRecord | undefined {
    const r = this.db
      .prepare("SELECT * FROM tasks WHERE lower(name) = lower(?)")
      .get(name) as Row | undefined;
    return r && toTask(r);
  }

  /** 按名称（不分大小写）排序。 */
  list(): TaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks ORDER BY lower(name)")
      .all() as Row[];
    return rows.map(toTask);
  }

  patch(id: string, p: TaskPatch): TaskRecord | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    if (p.spec && specKind(p.spec) !== current.kind) {
      throw new Error(`spec does not match task kind '${current.kind}'`);
    }
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    const put = (col: string, v: string | number | null | undefined) => {
      if (v === undefined) return;
      sets.push(`${col} = ?`);
      args.push(v);
    };
    put("name", p.name);
    put("description", p.description);
    put(
      "schedule",
      p.schedule === undefined ? undefined : JSON.stringify(p.schedule),
    );
    put("enabled", p.enabled === undefined ? undefined : p.enabled ? 1 : 0);
    put("paused_reason", p.pausedReason);
    put("app", p.app);
    put("spec", p.spec === undefined ? undefined : JSON.stringify(p.spec));
    put("notify", p.notify);
    put("catch_up", p.catchUp);
    put("next_at", p.nextAt);
    put("last_run_at", p.lastRunAt);
    put("failures", p.failures);
    put("workspace_id", p.workspaceId);
    put("updated_at", new Date().toISOString());
    try {
      this.db
        .prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`)
        .run(...args, id);
    } catch (err) {
      if (isUnique(err)) throw nameExists(p.name ?? current.name);
      throw err;
    }
    return this.get(id);
  }

  /** 连带 task_runs（外键级联）。 */
  remove(id: string): boolean {
    return (
      this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id).changes > 0
    );
  }

  /** 启用且 next_at 不晚于 nowIso 的任务，按 next_at 升序。 */
  due(nowIso: string): TaskRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM tasks WHERE enabled = 1 AND next_at <= ? ORDER BY next_at, id",
      )
      .all(nowIso) as Row[];
    return rows.map(toTask);
  }

  /** 启用任务里最早的 next_at；没有返回 null。 */
  earliestNextAt(): string | null {
    const r = this.db
      .prepare("SELECT min(next_at) AS at FROM tasks WHERE enabled = 1")
      .get() as { at: string | null };
    return r.at;
  }

  forWorkspace(workspaceId: string): TaskRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM tasks WHERE workspace_id = ? ORDER BY lower(name)",
      )
      .all(workspaceId) as Row[];
    return rows.map(toTask);
  }

  /** 挂在这个应用上的任务。 */
  forApp(app: string): TaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks WHERE app = ? ORDER BY lower(name)")
      .all(app) as Row[];
    return rows.map(toTask);
  }

  /** kind=wake 且目标是这个会话的任务。 */
  forTarget(sessionId: string): TaskRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM tasks WHERE kind = 'wake' AND json_extract(spec, '$.targetSessionId') = ? ORDER BY lower(name)",
      )
      .all(sessionId) as Row[];
    return rows.map(toTask);
  }

  /** 是否有 script 任务的 env 引用了这个密码库条目（供密码库删除前检查）。 */
  referencesSecret(secretId: string): boolean {
    const rows = this.db
      .prepare("SELECT spec FROM tasks WHERE kind = 'script'")
      .all() as { spec: string }[];
    return rows.some((r) =>
      (JSON.parse(r.spec) as ScriptSpec).env.some(
        (e) => e.secretId === secretId,
      ),
    );
  }

  addRun(r: NewRun): TaskRun {
    const id = uuidv7();
    this.db
      .prepare(
        `INSERT INTO task_runs (id, task_id, trigger, due_at, started_at, ended_at, status,
           session_id, exit_code, log_path, summary, denials)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        r.taskId,
        r.trigger,
        r.dueAt,
        r.startedAt,
        r.endedAt,
        r.status,
        r.sessionId,
        r.exitCode,
        r.logPath,
        r.summary,
        JSON.stringify(r.denials),
      );
    return this.getRun(id) as TaskRun;
  }

  getRun(id: string): TaskRun | undefined {
    const r = this.db.prepare("SELECT * FROM task_runs WHERE id = ?").get(id) as
      | RunRow
      | undefined;
    return r && toRun(r);
  }

  patchRun(id: string, p: RunPatch): TaskRun | undefined {
    const current = this.getRun(id);
    if (!current) return undefined;
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    const put = (col: string, v: string | number | null | undefined) => {
      if (v === undefined) return;
      sets.push(`${col} = ?`);
      args.push(v);
    };
    put("ended_at", p.endedAt);
    put("status", p.status);
    put("session_id", p.sessionId);
    put("exit_code", p.exitCode);
    put("log_path", p.logPath);
    put("summary", p.summary);
    put(
      "denials",
      p.denials === undefined ? undefined : JSON.stringify(p.denials),
    );
    if (sets.length === 0) return current;
    this.db
      .prepare(`UPDATE task_runs SET ${sets.join(", ")} WHERE id = ?`)
      .run(...args, id);
    return this.getRun(id);
  }

  /** 一个任务的运行记录，最新的在前（started_at 降序，同时刻按 id 降序），默认 50 条。 */
  listRuns(taskId: string, limit = 50): TaskRun[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at DESC, id DESC LIMIT ?",
      )
      .all(taskId, limit) as RunRow[];
    return rows.map(toRun);
  }

  runningRuns(): TaskRun[] {
    return (
      this.db
        .prepare("SELECT * FROM task_runs WHERE status = 'running'")
        .all() as RunRow[]
    ).map(toRun);
  }

  /** Server 重启：把所有 running 改成 interrupted 并写 endedAt，返回条数。 */
  interruptRunning(endedAt: string): number {
    return this.db
      .prepare(
        "UPDATE task_runs SET status = 'interrupted', ended_at = ? WHERE status = 'running'",
      )
      .run(endedAt).changes;
  }

  /** 这个会话是哪次运行出来的。wake 类也记 session_id，同一会话可能有多条，取最早的一条。 */
  runOfSession(sessionId: string): TaskRun | undefined {
    const r = this.db
      .prepare(
        "SELECT * FROM task_runs WHERE session_id = ? ORDER BY started_at, id",
      )
      .get(sessionId) as RunRow | undefined;
    return r && toRun(r);
  }

  /** 只保留最新的 keep 条运行记录，返回被删掉的那些（调用方据此清日志与会话）。 */
  pruneRuns(taskId: string, keep: number): TaskRun[] {
    return this.db.transaction((): TaskRun[] => {
      const gone = (
        this.db
          .prepare(
            "SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at DESC, id DESC LIMIT -1 OFFSET ?",
          )
          .all(taskId, keep) as RunRow[]
      ).map(toRun);
      const del = this.db.prepare("DELETE FROM task_runs WHERE id = ?");
      for (const r of gone) del.run(r.id);
      return gone;
    })();
  }
}
