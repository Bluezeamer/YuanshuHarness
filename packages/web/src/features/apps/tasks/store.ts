import { fetchApps } from "../../../api/apps";
import { listConnections } from "../../../api/connections";
import { loadToken } from "../../../api/http";
import { listLibrary } from "../../../api/sessionLibrary";
import {
  createTask,
  deleteTask,
  fetchRunLog,
  fetchRuns,
  fetchTasks,
  type NewTask,
  patchTask,
  runTask,
  type TaskRun,
  type TaskView,
} from "../../../api/tasks";
import { listWorkspaces } from "../../../api/workspaces";
import { type ActionError, describeError } from "./errors";
import { deliverTargets, type Editable, patchOf, problemOf } from "./model";

type Failed = { ok: false } & ActionError;
export type Outcome<T> = { ok: true; data: T } | Failed;

export interface Brief {
  id: string;
  name: string;
}

export type PageState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | {
      phase: "ready";
      tasks: TaskView[];
      /** 会话任务可选的工作区（不含已归档）。 */
      workspaces: Brief[];
      /** 脚本任务可选的主机：Server 本机与已登记的连接；id 是环境 id。 */
      hosts: Brief[];
      /** 任务可以挂靠的应用；id 是应用名。 */
      apps: Brief[];
      /** 脚本任务的输出可以交付到的会话，按最近更新排；name 已带上时间。 */
      sessions: Brief[];
    };

export interface StoreDeps {
  token?: () => string | null;
}

const fail = (e: unknown): Failed => ({ ok: false, ...describeError(e) });

/**
 * 定时任务页的外部 store（配合 useSyncExternalStore）。
 * 设置（名称、触发、内容、策略）走 `save`，由页面的草稿驱动；暂停 / 继续、立即运行、删除是立即执行的动作，
 * 结果的提示（右下角）由调用方弹。
 */
export function createTasksStore(deps: StoreDeps = {}) {
  const token = deps.token ?? loadToken;
  let state: PageState = { phase: "loading" };
  const subs = new Set<() => void>();

  const set = (next: PageState) => {
    state = next;
    for (const f of subs) f();
  };
  const ready = () => (state.phase === "ready" ? state : null);
  const put = (t: TaskView) => {
    const cur = ready();
    if (cur)
      set({ ...cur, tasks: cur.tasks.map((x) => (x.id === t.id ? t : x)) });
  };

  const run = async <T>(job: () => Promise<T>): Promise<Outcome<T>> => {
    try {
      return { ok: true, data: await job() };
    } catch (e) {
      return fail(e);
    }
  };

  const refresh = async (): Promise<void> => {
    if (!ready()) return;
    try {
      const tasks = await fetchTasks(token());
      const cur = ready();
      if (cur) set({ ...cur, tasks });
    } catch {
      // 下一轮再试
    }
  };

  return {
    subscribe(fn: () => void) {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
    getSnapshot: (): PageState => state,

    /** 首次加载显示 loading；已有数据时静默刷新。工作区、主机与应用读不到不挡住任务。 */
    async load(): Promise<void> {
      if (state.phase !== "ready") set({ phase: "loading" });
      const t = token();
      const [tasks, spaces, conns, apps, sessions] = await Promise.allSettled([
        fetchTasks(t),
        listWorkspaces(t),
        listConnections(t),
        fetchApps(t),
        listLibrary(t, { status: ["running", "idle", "blocked"] }),
      ]);
      if (tasks.status === "rejected") {
        if (state.phase !== "ready")
          set({ phase: "error", message: describeError(tasks.reason).message });
        return;
      }
      set({
        phase: "ready",
        tasks: tasks.value,
        workspaces:
          spaces.status === "fulfilled"
            ? spaces.value
                .filter((w) => !w.archived)
                .map((w) => ({ id: w.id, name: w.name }))
            : [],
        hosts:
          conns.status === "fulfilled"
            ? [
                {
                  id: conns.value.server.environmentId,
                  name: conns.value.server.label,
                },
                ...conns.value.connections.map((c) => ({
                  id: c.id,
                  name: c.label,
                })),
              ]
            : [],
        apps:
          apps.status === "fulfilled"
            ? apps.value.map((a) => ({ id: a.name, name: a.name }))
            : [],
        sessions:
          sessions.status === "fulfilled" ? deliverTargets(sessions.value) : [],
      });
    },

    /** 只刷新任务（运行中的状态靠它跟上）；失败就保留现有的。 */
    refresh,

    create(input: NewTask): Promise<Outcome<TaskView>> {
      return run(async () => {
        const t = await createTask(token(), input);
        const cur = ready();
        if (cur) set({ ...cur, tasks: [...cur.tasks, t] });
        return t;
      });
    },

    /** 保存草稿：只发有变化的字段。 */
    save(t: TaskView, draft: Editable): Promise<Outcome<TaskView>> {
      const problem = problemOf(t.kind, draft);
      if (problem)
        return Promise.resolve({ ok: false, message: problem, code: null });
      return run(async () => {
        const patch = patchOf(t, draft);
        if (Object.keys(patch).length === 0) return t;
        const next = await patchTask(token(), t.id, patch);
        put(next);
        return next;
      });
    },

    /** 暂停或继续；继续时从现在起重算下一次，不补跑。 */
    setEnabled(t: TaskView, enabled: boolean): Promise<Outcome<TaskView>> {
      return run(async () => {
        const next = await patchTask(token(), t.id, { enabled });
        put(next);
        return next;
      });
    },

    /** 立即运行一次：返回刚开始的运行记录，并刷新任务的运行状态。 */
    runNow(t: TaskView): Promise<Outcome<TaskRun>> {
      return run(async () => {
        const r = await runTask(token(), t.id);
        void refresh();
        return r;
      });
    },

    remove(t: TaskView): Promise<Outcome<null>> {
      return run(async () => {
        await deleteTask(token(), t.id);
        const cur = ready();
        if (cur) set({ ...cur, tasks: cur.tasks.filter((x) => x.id !== t.id) });
        return null;
      });
    },

    runs: (t: TaskView): Promise<Outcome<TaskRun[]>> =>
      run(() => fetchRuns(token(), t.id)),

    log: (t: TaskView, runId: string): Promise<Outcome<string>> =>
      run(() => fetchRunLog(token(), t.id, runId)),
  };
}

export type TasksStore = ReturnType<typeof createTasksStore>;
