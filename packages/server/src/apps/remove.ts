// 删除应用的共用流程（界面的 DELETE 与 agent 的 app_delete 走同一份）：挂着任务的应用要先定任务怎么办。
import { HttpError } from "../lib/http-error.js";
import type { TaskService } from "../schedule/service.js";
import type { AppService } from "./service.js";

/** delete：任务一并删；detach：取消挂靠并暂停（`app-removed`）。 */
export type TaskFate = "delete" | "detach";

export const isTaskFate = (v: unknown): v is TaskFate =>
  v === "delete" || v === "detach";

export async function removeApp(
  apps: Pick<AppService, "get" | "remove">,
  tasks: Pick<TaskService, "forApp" | "releaseApp">,
  name: string,
  how: unknown,
): Promise<void> {
  await apps.get(name);
  const attached = tasks.forApp(name);
  if (attached.length > 0) {
    if (!isTaskFate(how))
      throw new HttpError(
        "app_has_tasks",
        "Tasks belong to this app: say whether to delete them or to detach and pause them.",
        409,
        { tasks: attached.map((t) => t.name) },
      );
    await tasks.releaseApp(name, how);
  }
  await apps.remove(name);
}
