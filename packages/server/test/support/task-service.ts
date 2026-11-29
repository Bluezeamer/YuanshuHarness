// 任务服务的测试夹具（schedule/service.test.ts 与 api/tasks.test.ts 共用）。
import { HttpError } from "../../src/lib/http-error.js";
import {
  TaskService,
  type TaskServiceDeps,
} from "../../src/schedule/service.js";
import { openDatabase } from "../../src/store/db.js";
import { TaskStore } from "../../src/store/tasks.js";
import { makeTmpDir } from "./tmp-registry.js";

/** 真库，调度器与清理换成记录调用的替身；主机 local / h1、工作区 w1、会话 s1、应用 tech 存在。 */
export function serviceKit(over: Partial<TaskServiceDeps> = {}) {
  const tasks = new TaskStore(openDatabase(makeTmpDir("yuanshu-task-svc-")));
  const state = { pokes: 0, running: false, removed: [] as string[] };
  const service = new TaskService({
    tasks,
    scheduler: {
      poke: () => {
        state.pokes += 1;
      },
      isRunning: () => state.running,
      runNow: async (id) => {
        if (!tasks.get(id))
          throw new HttpError("not_found", "Task not found.", 404);
        return tasks.addRun({
          taskId: id,
          trigger: "manual",
          dueAt: "2026-03-01T00:00:00.000Z",
          startedAt: "2026-03-01T00:00:00.000Z",
          endedAt: null,
          status: "running",
          sessionId: null,
          exitCode: null,
          logPath: null,
          summary: "",
          denials: [],
        });
      },
    },
    retention: {
      removeTask: async (id) => {
        state.removed.push(id);
        return tasks.remove(id);
      },
    },
    hostExists: (id) => id === "local" || id === "h1",
    workspaceExists: (id) => id === "w1",
    sessionAlive: (id) => id === "s1",
    workspaceOfSession: (id) => (id === "s1" ? "w1" : null),
    appExists: (name) => name === "tech",
    ...over,
  });
  return { tasks, service, state };
}
