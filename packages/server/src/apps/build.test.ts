// 构建执行（apps/build.ts）：真 sh 跑命令、日志落盘并覆盖、环境白名单、超时按组杀、取消、全局一次一个。
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { BuildRunner } from "./build.js";

const runners: BuildRunner[] = [];
afterEach(() => {
  for (const r of runners.splice(0)) r.cancel("a");
});

function makeRunner(): BuildRunner {
  const r = new BuildRunner();
  runners.push(r);
  return r;
}

/** 一个应用的构建目录：cwd 与 data 分开，日志放在 data 下（与生产一致）。 */
function dirs(prefix: string): {
  cwd: string;
  dataDir: string;
  logFile: string;
} {
  const cwd = makeTmpDir(`yuanshu-build-${prefix}-`);
  const dataDir = path.join(cwd, "data");
  mkdirSync(dataDir, { recursive: true });
  return { cwd, dataDir, logFile: path.join(dataDir, ".build.log") };
}

test("在应用目录里经 sh -c 跑：输出落日志、写文件到 cwd、拿到 APP_DATA", async () => {
  const r = makeRunner();
  const { cwd, dataDir, logFile } = dirs("ok");
  const res = await r.run("a", {
    command: 'echo "building"; echo hi > out.txt; echo "data=$APP_DATA"',
    cwd,
    dataDir,
    logFile,
  });
  expect(res.ok).toBe(true);
  expect(res.error).toBeNull();
  expect(readFileSync(path.join(cwd, "out.txt"), "utf8")).toBe("hi\n");
  const log = readFileSync(logFile, "utf8");
  expect(log).toContain("building");
  expect(log).toContain(`data=${dataDir}`);
  expect(res.logTail).toContain("building");
});

test("非 0 退出给一句英文，日志尾部带上最后几行；日志每次覆盖", async () => {
  const r = makeRunner();
  const { cwd, dataDir, logFile } = dirs("fail");
  await r.run("a", { command: "echo first", cwd, dataDir, logFile });
  expect(readFileSync(logFile, "utf8")).toContain("first");
  const res = await r.run("a", {
    command: 'echo "boom: npm ERR"; exit 3',
    cwd,
    dataDir,
    logFile,
  });
  expect(res.ok).toBe(false);
  expect(res.error).toBe("build exited with code 3");
  expect(res.logTail).toContain("boom: npm ERR");
  // 上一次的输出被覆盖，不残留
  expect(readFileSync(logFile, "utf8")).not.toContain("first");
});

test("环境只有基础白名单与 APP_DATA：不带 Server 变量，也不带应用的 env", async () => {
  process.env.YS_BUILD_LEAK = "server-only";
  const r = makeRunner();
  const { cwd, dataDir, logFile } = dirs("env");
  const res = await r.run("a", {
    command: 'echo "leak=-$YS_BUILD_LEAK- data=-$APP_DATA-"',
    cwd,
    dataDir,
    logFile,
  });
  delete process.env.YS_BUILD_LEAK;
  expect(res.ok).toBe(true);
  expect(res.logTail).toContain("leak=--");
  expect(res.logTail).toContain(`data=-${dataDir}-`);
});

test("超时：按进程组杀，错误说超时，不留悬挂进程", async () => {
  const r = makeRunner();
  const { cwd, dataDir, logFile } = dirs("slow");
  // 孙进程也一起杀掉：由 sh 起的 sleep 在同一个进程组里
  const res = await r.run("a", {
    command: "sleep 5 & sleep 5; echo never",
    cwd,
    dataDir,
    logFile,
    timeoutMs: 200,
  });
  expect(res.ok).toBe(false);
  expect(res.error).toBe("build timed out after 200ms");
});

test("cancel 在跑的构建：按组杀掉，立刻返回 cancelled", async () => {
  const r = makeRunner();
  const d = dirs("cancel-run");
  const started = Date.now();
  const job = r.run("a", { command: "sleep 5; echo never", ...d });
  // 等它真的跑起来
  await new Promise((done) => setTimeout(done, 100));
  expect(r.running("a")).toBe(true);
  r.cancel("a");
  expect(await job).toEqual({ ok: false, error: "cancelled", logTail: "" });
  expect(Date.now() - started).toBeLessThan(3000);
  expect(r.running("a")).toBe(false);
});

test("cancel 排队的构建：立刻返回 cancelled，不必等别人那次跑完", async () => {
  const r = makeRunner();
  const other = dirs("cancel-other");
  const mine = dirs("cancel-queue");
  const slow = r.run("b", { command: "sleep 1; echo b", ...other });
  const queued = r.run("a", { command: "echo a", ...mine });
  const started = Date.now();
  r.cancel("a");
  expect(await queued).toEqual({ ok: false, error: "cancelled", logTail: "" });
  expect(Date.now() - started).toBeLessThan(800);
  // 别的应用照常跑完
  expect((await slow).ok).toBe(true);
  expect(r.running("a")).toBe(false);
});

test("全局一次只跑一个：两个应用并发 run，第二个在第一个结束后才开始", async () => {
  const r = makeRunner();
  const one = dirs("serial1");
  const two = dirs("serial2");
  const marker = path.join(one.cwd, "second-started");
  const first = r.run("a", {
    command: `sleep 0.3; echo first-done > ${path.join(one.cwd, "first-done")}`,
    ...one,
  });
  const second = r.run("b", {
    // 第一个还没结束就不该看到它的产物
    command: `[ -f ${one.cwd}/first-done ] && echo yes > ${marker} || echo no > ${marker}`,
    ...two,
  });
  expect((await first).ok).toBe(true);
  expect((await second).ok).toBe(true);
  expect(readFileSync(marker, "utf8").trim()).toBe("yes");
  expect(existsSync(path.join(one.cwd, "first-done"))).toBe(true);
});

test("写日志的目录不存在也照常跑（TailLog 自己建目录）", async () => {
  const r = makeRunner();
  const cwd = makeTmpDir("yuanshu-build-nodata-");
  const logFile = path.join(cwd, "data", "sub", ".build.log");
  const res = await r.run("a", {
    command: "echo ok",
    cwd,
    dataDir: path.join(cwd, "data"),
    logFile,
  });
  expect(res.ok).toBe(true);
  expect(existsSync(logFile)).toBe(true);
});
