import { useEffect, useState, useSyncExternalStore } from "react";
import { loadToken } from "../../../api/http";
import { fetchTasks, type TaskView } from "../../../api/tasks";
import { localKey, readLocal, writeLocal } from "../../../app/localState";

// 左轨「应用」入口上的小点：有失败或被拒动作的运行，而用户还没看过（apps.md §6）。
// 「看过」= 打开了任务页，记在浏览器本地；不推送、不弹提示。

const SEEN_KEY = localKey("tasks", "seen-at");
const POLL_MS = 60_000;

const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

const seenAt = (): number =>
  readLocal(SEEN_KEY, (v) => (typeof v === "number" ? v : null)) ?? 0;

/** 任务页打开着就一直记：用户正在看，这时到的运行不算「没看过」。 */
export function markTasksSeen(now = Date.now()): void {
  writeLocal(SEEN_KEY, now);
  for (const f of listeners) f();
}

/** 最近一次运行结束在 seen 之后，且失败（含超时）或有被拒动作。 */
export function hasUnseenProblem(
  tasks: readonly Pick<TaskView, "lastRun">[],
  seen: number,
): boolean {
  return tasks.some((t) => {
    const r = t.lastRun;
    if (!r?.endedAt || Date.parse(r.endedAt) <= seen) return false;
    return r.status === "failed" || r.status === "timeout" || r.denials > 0;
  });
}

export function useTasksAttention(): boolean {
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const seen = useSyncExternalStore(subscribe, seenAt);
  useEffect(() => {
    const poll = () => {
      if (document.hidden) return;
      fetchTasks(loadToken()).then(setTasks, () => {
        // 下一轮再试：小点不值得为读不到而报错
      });
    };
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => clearInterval(timer);
  }, []);
  return hasUnseenProblem(tasks, seen);
}
