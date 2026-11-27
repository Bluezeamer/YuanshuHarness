// script 运行器：真的在本机 shell 里跑，检查退出码、日志、环境变量、cwd 与超时。
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { LocalEnv } from "../env/local.js";
import { openDatabase } from "../store/db.js";
import { TaskStore } from "../store/tasks.js";
import { commandLine, scriptRunner } from "./run-script.js";
import { runContext, scriptTask } from "./testkit.js";

const setup = (secrets: Record<string, string> = {}) => {
  const dataDir = makeTmpDir("yuanshu-run-script-");
  const store = new TaskStore(openDatabase(dataDir));
  const local = new LocalEnv();
  const run = scriptRunner({
    env: (id) => (id === "local" ? local : null),
    reveal: (id) => secrets[id] ?? null,
    dataDir,
  });
  return { dataDir, store, run };
};

test("退出码 0 成功：摘要取日志末尾，日志落在 schedule/runs，默认在任务目录里运行", async () => {
  const { dataDir, store, run } = setup();
  const ctx = runContext(
    store,
    scriptTask("a", {}, { command: "pwd; echo done" }),
  );
  const result = await run(ctx);

  const work = path.join(dataDir, "schedule", "work", ctx.task.id);
  expect(result).toMatchObject({ status: "succeeded", exitCode: 0 });
  expect(result.summary).toBe(`${work}\ndone`);
  expect(result.logPath).toBe(
    path.join(dataDir, "schedule", "runs", `${ctx.run.id}.log`),
  );
  expect(readFileSync(result.logPath as string, "utf8")).toBe(
    `${work}\ndone\n`,
  );
  expect(ctx.patches).toEqual([{ logPath: result.logPath }]); // 运行中就能点到日志
  expect(existsSync(work)).toBe(true);
});

test("退出码非 0 记 failed，带退出码；没有输出时摘要写退出码", async () => {
  const { store, run } = setup();
  const loud = await run(
    runContext(store, scriptTask("a", {}, { command: "echo oops; exit 3" })),
  );
  expect(loud).toMatchObject({
    status: "failed",
    exitCode: 3,
    summary: "oops",
  });
  const quiet = await run(
    runContext(store, scriptTask("b", {}, { command: "exit 4" })),
  );
  expect(quiet).toMatchObject({
    status: "failed",
    exitCode: 4,
    summary: "exited with code 4",
  });
});

test("args 逐个加引号追加在命令后面", async () => {
  expect(commandLine("echo hi", ["a b", "it's"])).toBe(
    `echo hi 'a b' 'it'\\''s'`,
  );
  const { store, run } = setup();
  const r = await run(
    runContext(
      store,
      scriptTask("a", {}, { command: "printf '%s|'", args: ["a", "b c"] }),
    ),
  );
  expect(r.summary).toBe("a|b c|");
});

test("明文与密码库引用的环境变量并进进程环境，原有的环境变量（HOME）仍在", async () => {
  const { store, run } = setup({ s1: "sekret" });
  const r = await run(
    runContext(
      store,
      scriptTask(
        "a",
        {},
        {
          command:
            'printf "%s:%s:%s" "$A" "$B" "$(test -n "$HOME" && echo home)"',
          env: [
            { key: "A", value: "1" },
            { key: "B", secretId: "s1", prefix: "k-" },
          ],
        },
      ),
    ),
  );
  expect(r.summary).toBe("1:k-sekret:home");
});

test("给了 cwd 就用它；引用的密码库条目没了就失败并点名", async () => {
  const { store, run } = setup();
  const dir = makeTmpDir("yuanshu-run-script-cwd-");
  const r = await run(
    runContext(store, scriptTask("a", {}, { command: "pwd", cwd: dir })),
  );
  expect(r.summary).toBe(dir);
  await expect(
    run(
      runContext(
        store,
        scriptTask("b", {}, { env: [{ key: "TOKEN", secretId: "gone" }] }),
      ),
    ),
  ).rejects.toThrow(/TOKEN/);
});

test("超时：杀掉进程记 timeout", async () => {
  const { store, run } = setup();
  const started = Date.now();
  const r = await run(
    runContext(
      store,
      scriptTask("a", {}, { command: "sleep 5", timeoutSec: 1 }),
    ),
  );
  expect(r).toMatchObject({ status: "timeout", exitCode: null });
  expect(r.summary).toMatch(/timed out after 1s/);
  expect(Date.now() - started).toBeLessThan(4000);
});

test("主机不存在直接报错", async () => {
  const { store, run } = setup();
  await expect(
    run(runContext(store, scriptTask("a", {}, { host: "ghost" }))),
  ).rejects.toThrow(/ghost/);
});
