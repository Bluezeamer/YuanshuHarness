// 状态汇总（apps/status.ts）：只测纯函数，进程与健康都用现造的状态。
import { expect, test } from "vitest";
import type { HealthInfo } from "./health.js";
import type { ProcessStatus } from "./process.js";
import { appStatusOf, type StatusInput } from "./status.js";
import type { BuildInfo } from "./types.js";

const NONE: BuildInfo = { state: "none", at: null, error: null };
const OK: BuildInfo = {
  state: "ok",
  at: "2026-01-01T00:00:00.000Z",
  error: null,
};
const BUILDING: BuildInfo = {
  state: "building",
  at: null,
  error: null,
};
const FAILED: BuildInfo = {
  state: "failed",
  at: null,
  error: "build exited with code 1",
};
const IDLE: BuildInfo = { state: "idle", at: null, error: null };

const run = (over: Partial<ProcessStatus> = {}): ProcessStatus => ({
  phase: "running",
  pid: 100,
  port: 4000,
  failures: 0,
  restarts: 0,
  startedAt: "2026-01-01T00:00:00.000Z",
  lastExit: null,
  nextRetryAt: null,
  error: null,
  ...over,
});

const base = (over: Partial<StatusInput>): StatusInput => ({
  type: "static",
  enabled: true,
  build: NONE,
  pageReady: true,
  run: null,
  health: null,
  pending: false,
  ...over,
});

const health = (info: HealthInfo | null): StatusInput["health"] => ({
  path: "/health",
  info,
});

test("static：有页面 ready，没有 missing，构建中 building", () => {
  expect(appStatusOf(base({})).phase).toBe("ready");
  expect(appStatusOf(base({ pageReady: false })).phase).toBe("missing");
  expect(appStatusOf(base({ build: BUILDING })).phase).toBe("building");
  // static 没有 health 与 entry
  const status = appStatusOf(base({}));
  expect(status.health).toBeNull();
  expect(status.entry).toBeNull();
  expect(status.build).toEqual(NONE);
});

test("dynamic：构建中 building（优先于进程）", () => {
  const status = appStatusOf(
    base({
      type: "dynamic",
      build: BUILDING,
      run: run(),
      health: health({ state: "ok", checkedAt: "x", error: null }),
    }),
  );
  expect(status.phase).toBe("building");
});

test("dynamic：stopped / starting / healthy / unhealthy / backoff / gave-up", () => {
  const dyn = (over: Partial<StatusInput>) =>
    appStatusOf(base({ type: "dynamic", build: OK, ...over }));

  expect(dyn({ run: run({ phase: "stopped", port: null }) }).phase).toBe(
    "stopped",
  );
  // 没有进程层
  expect(dyn({ run: null }).phase).toBe("stopped");
  expect(dyn({ run: run({ phase: "starting" }) }).phase).toBe("starting");
  expect(dyn({ run: run() }).phase).toBe("healthy");
  expect(dyn({ run: run({ phase: "backoff" }) }).phase).toBe("backoff");
  expect(dyn({ run: run({ phase: "gave-up" }) }).phase).toBe("gave-up");
  // 还没探到：unknown 不算失败
  expect(dyn({ run: run(), health: health(null) }).phase).toBe("healthy");
  expect(
    dyn({
      run: run(),
      health: health({ state: "ok", checkedAt: "x", error: null }),
    }).phase,
  ).toBe("healthy");
  const failing = dyn({
    run: run(),
    health: health({
      state: "failing",
      checkedAt: "2026-01-01T00:00:00.000Z",
      error: "connection refused",
    }),
  });
  expect(failing.phase).toBe("unhealthy");
  expect(failing.health).toEqual({
    path: "/health",
    state: "failing",
    checkedAt: "2026-01-01T00:00:00.000Z",
    error: "connection refused",
  });
});

test("health 字段：没有记录是 unknown，path 取自清单", () => {
  const status = appStatusOf(
    base({ type: "dynamic", run: run(), health: health(null) }),
  );
  expect(status.health).toEqual({
    path: "/health",
    state: "unknown",
    checkedAt: null,
    error: null,
  });
  // 清单没写 path：只查端口
  expect(
    appStatusOf(
      base({ type: "dynamic", run: run(), health: { path: null, info: null } }),
    ).health?.path,
  ).toBeNull();
});

test("构建失败但旧版本还在跑：phase 照运行情况，失败只在 build.state", () => {
  const dyn = appStatusOf(
    base({
      type: "dynamic",
      build: FAILED,
      run: run(),
      health: health({ state: "ok", checkedAt: "x", error: null }),
    }),
  );
  expect(dyn.phase).toBe("healthy");
  expect(dyn.build.state).toBe("failed");
  expect(dyn.build.error).toBe("build exited with code 1");
  // static 同理：旧页面还在就是 ready
  const stat = appStatusOf(base({ build: FAILED, pageReady: true }));
  expect(stat.phase).toBe("ready");
  expect(stat.build.state).toBe("failed");
});

test("entry 只在 starting / running（healthy / unhealthy）且有端口时给", () => {
  const dyn = (over: Partial<StatusInput>) =>
    appStatusOf(base({ type: "dynamic", run: run(), ...over }));
  expect(dyn({ run: run({ phase: "starting" }) }).entry).toBe(
    "http://127.0.0.1:4000",
  );
  expect(dyn({}).entry).toBe("http://127.0.0.1:4000");
  expect(
    dyn({
      run: run(),
      health: health({ state: "failing", checkedAt: "x", error: "e" }),
    }).entry,
  ).toBe("http://127.0.0.1:4000");
  expect(dyn({ run: run({ phase: "backoff" }) }).entry).toBeNull();
  expect(dyn({ run: run({ phase: "stopped" }) }).entry).toBeNull();
  expect(dyn({ run: run({ port: null }) }).entry).toBeNull();
  // static 永远没有 entry
  expect(appStatusOf(base({})).entry).toBeNull();
});

test("pending 原样透传；不给就不出现在结果里", () => {
  expect(appStatusOf(base({ pending: true })).pending).toBe(true);
  expect(appStatusOf(base({ pending: false })).pending).toBeUndefined();
  expect(appStatusOf(base({ pending: true, build: IDLE })).pending).toBe(true);
});
