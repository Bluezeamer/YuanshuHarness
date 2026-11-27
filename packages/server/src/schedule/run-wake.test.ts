// wake 运行器：注入成功即成功；目标没了就暂停任务。
import { expect, test, vi } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { openDatabase } from "../store/db.js";
import { TaskStore } from "../store/tasks.js";
import { wakeRunner } from "./run-wake.js";
import { PauseTask } from "./scheduler.js";
import { runContext, wakeTask } from "./testkit.js";

const store = () =>
  new TaskStore(openDatabase(makeTmpDir("yuanshu-run-wake-")));

test("往目标会话注入带任务名与提示词的消息，记录目标会话", async () => {
  const wake = vi.fn(async () => true);
  const ctx = runContext(
    store(),
    wakeTask("nightly", {}, { targetSessionId: "s1", prompt: "check it" }),
  );
  const result = await wakeRunner({ wake })(ctx);

  expect(result).toMatchObject({ status: "succeeded", sessionId: "s1" });
  expect(wake).toHaveBeenCalledWith("s1", expect.stringContaining("check it"), {
    taskId: ctx.task.id,
    taskName: "nightly",
    dueAt: ctx.run.dueAt,
    prompt: "check it",
  });
});

test("目标会话不存在或已归档：抛 PauseTask(target-gone)", async () => {
  const ctx = runContext(store(), wakeTask("nightly"));
  await expect(
    wakeRunner({ wake: async () => false })(ctx),
  ).rejects.toMatchObject({
    constructor: PauseTask,
    reason: "target-gone",
  });
});
