// app.yaml 的解析：static / dynamic 各形态、未知键与放错位置的键、env 的换形、health 时长、build。
import { expect, test } from "vitest";
import { type Manifest, parseManifest } from "./manifest.js";

const ok = (text: string): Manifest => {
  const r = parseManifest(text);
  if (!("manifest" in r)) throw new Error(r.problem);
  return r.manifest;
};
const problem = (text: string) => {
  const r = parseManifest(text);
  if (!("problem" in r)) throw new Error("expected a problem");
  expect(r.problem.startsWith("app.yaml ")).toBe(true);
  return r.problem;
};

test("static：output 缺省 public，写了就去掉前导 ./；build 可选", () => {
  expect(ok("type: static")).toEqual({
    type: "static",
    output: "public",
    build: null,
  });
  expect(ok("type: static\nstatic:\n  output: ./dist")).toEqual({
    type: "static",
    output: "dist",
    build: null,
  });
  expect(ok("type: static\nstatic:\n  output: dist")).toEqual(
    ok("type: static\nstatic:\n  output: ./dist"),
  );
  expect(
    ok("type: static\nbuild:\n  command: npm ci --omit=dev && npm run build"),
  ).toMatchObject({
    output: "public",
    build: { command: "npm ci --omit=dev && npm run build" },
  });
});

test("dynamic：start 必填，cwd 相对应用目录，env 换成启动用的形状", () => {
  expect(ok("type: dynamic\ndynamic:\n  start: node server.js")).toEqual({
    type: "dynamic",
    build: null,
    run: { start: "node server.js", cwd: null, env: [] },
    health: { path: null, timeoutMs: 30_000 },
  });
  const m = ok(
    [
      "type: dynamic",
      "build:",
      "  command: npm ci",
      "dynamic:",
      "  start: node server.js",
      "  cwd: ./src",
      "  env:",
      "  - { name: NEWS_API_KEY, secret: news-api-key, description: 新闻接口密钥 }",
      "  - { name: LOG_LEVEL, value: info }",
      "  - { name: PORT_N, value: 8080 }",
      "  - { name: DEBUG, value: true }",
      "health:",
      "  path: /health",
      "  timeout: 15s",
    ].join("\n"),
  );
  expect(m).toEqual({
    type: "dynamic",
    build: { command: "npm ci" },
    run: {
      start: "node server.js",
      cwd: "src",
      // description 只给人看，解析后丢掉；数字与布尔转成字符串
      env: [
        { key: "NEWS_API_KEY", secretId: "news-api-key" },
        { key: "LOG_LEVEL", value: "info" },
        { key: "PORT_N", value: "8080" },
        { key: "DEBUG", value: "true" },
      ],
    },
    health: { path: "/health", timeoutMs: 15_000 },
  });
});

test("health 时长：s / m / 纯数字（秒），1s 到 10m，其余给问题", () => {
  const timeout = (v: string) => {
    const m = ok(
      `type: dynamic\ndynamic:\n  start: x\nhealth:\n  timeout: ${v}`,
    );
    if (m.type !== "dynamic") throw new Error("expected dynamic");
    return m.health.timeoutMs;
  };
  expect(timeout("1s")).toBe(1000);
  expect(timeout("2m")).toBe(120_000);
  expect(timeout("30")).toBe(30_000);
  expect(timeout("10m")).toBe(600_000);
  for (const bad of ["0s", "11m", "-5", "1.5s", "abc", "10ms"])
    expect(() => timeout(bad), bad).toThrow();
  expect(
    problem("type: dynamic\ndynamic:\n  start: x\nhealth:\n  timeout: 11m"),
  ).toContain("health.timeout");
});

test("health.path：以 / 开头、不含空白", () => {
  expect(
    problem("type: dynamic\ndynamic:\n  start: x\nhealth:\n  path: health"),
  ).toContain("health.path");
  expect(
    problem("type: dynamic\ndynamic:\n  start: x\nhealth:\n  path: /a b"),
  ).toContain("health.path");
  const m = ok("type: dynamic\ndynamic:\n  start: x\nhealth:\n  path: /");
  expect(m.type === "dynamic" && m.health.path).toBe("/");
});

test("缺 type、type 非法、未知键、放错位置的键都给问题", () => {
  expect(problem("build:\n  command: x")).toContain("type is required");
  expect(problem("type: docker")).toContain("type must be static or dynamic");
  expect(problem("type: static\ntypo: 1")).toContain("unknown key typo");
  expect(problem("type: static\nstatic:\n  outpoot: dist")).toContain(
    "unknown key static.outpoot",
  );
  expect(
    problem("type: dynamic\ndynamic:\n  start: x\n  ports: 3000"),
  ).toContain("unknown key dynamic.ports");
  expect(problem("type: static\ndynamic:\n  start: x")).toContain("dynamic");
  expect(problem("type: static\nhealth:\n  path: /health")).toContain("health");
  expect(
    problem("type: dynamic\ndynamic:\n  start: x\nstatic:\n  output: d"),
  ).toContain("static");
  expect(problem("- a\n- b")).toContain("mapping");
});

test("dynamic：缺 start 与非字符串的 start", () => {
  expect(problem("type: dynamic")).toContain("dynamic.start is required");
  expect(problem("type: dynamic\ndynamic:\n  cwd: src")).toContain(
    "dynamic.start is required",
  );
  expect(problem("type: dynamic\ndynamic:\n  start: 42")).toContain(
    "dynamic.start",
  );
  expect(problem("type: dynamic\ndynamic:\n  start: ''")).toContain(
    "dynamic.start",
  );
  expect(problem("type: dynamic\ndynamic:\n  start: x\n  cwd: 12")).toContain(
    "dynamic.cwd",
  );
});

test("相对路径：绝对路径与 .. 都不行；output 不能是 . / data / .git", () => {
  expect(problem("type: dynamic\ndynamic:\n  start: x\n  cwd: /etc")).toContain(
    "dynamic.cwd",
  );
  expect(
    problem("type: dynamic\ndynamic:\n  start: x\n  cwd: ../out"),
  ).toContain("dynamic.cwd");
  for (const output of [".", "data", ".git", "..", "/srv", "a/../b"])
    expect(
      problem(`type: static\nstatic:\n  output: ${output}`),
      output,
    ).toContain("static.output");
});

test("env 的非法写法：既无 value 也无 secret、两个都给、不是列表", () => {
  const env = (body: string) =>
    problem(`type: dynamic\ndynamic:\n  start: x\nenv:\n${body}`);
  expect(env("  - { name: A }")).toContain("env");
  expect(env("  - { name: A, value: x, secret: y }")).toContain("env");
  expect(env("  - oops")).toContain("env");
  expect(problem("type: dynamic\ndynamic:\n  start: x\nenv: oops")).toContain(
    "env",
  );
  expect(env("  - { name: A, value: x }\n  - { name: A, value: y }")).toContain(
    "env",
  );
});

test("build.command 必填且非空", () => {
  expect(problem("type: static\nbuild:\n  command: ''")).toContain(
    "build.command",
  );
  expect(problem("type: static\nbuild: {}")).toContain("build.command");
  expect(problem("type: static\nbuild:\n  run: x")).toContain("build.run");
});

test("YAML 本身写坏了（重复键）给解析问题", () => {
  expect(problem("type: static\ntype: dynamic")).toContain("cannot be parsed");
});
