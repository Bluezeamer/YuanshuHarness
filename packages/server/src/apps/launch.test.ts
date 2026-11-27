// dynamic 应用的启动规格：按 app.yaml 现读、经 sh -c 执行、cwd 相对应用目录、密码库引用取明文、明文不展开 ${VAR}。
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { appLaunch } from "./launch.js";

let home: string;
beforeEach(() => {
  home = makeTmpDir("yuanshu-apps-launch-");
});

const write = (name: string, appYaml: string) => {
  const dir = path.join(home, "apps", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "APP.md"),
    `---\nname: ${name}\ndescription: demo\n---\n\n# ${name}\n`,
  );
  writeFileSync(path.join(dir, "app.yaml"), appYaml);
  return dir;
};
const reveal = (id: string) => (id === "news-key" ? "s3cret" : null);

test("启动命令取自 app.yaml，经 sh -c 执行；cwd 相对应用目录，缺省就是应用目录；数据目录是 data/", () => {
  const dir = write(
    "pl",
    "type: dynamic\ndynamic:\n  start: node server.js --quiet\n  cwd: src",
  );
  expect(appLaunch({ home, reveal })("pl")).toEqual({
    command: "sh",
    args: ["-c", "node server.js --quiet"],
    cwd: path.join(dir, "src"),
    env: {},
    dataDir: path.join(dir, "data"),
    ready: { path: null, timeoutMs: 30_000 },
  });
  const bare = write(
    "bare",
    "type: dynamic\ndynamic:\n  start: node server.js",
  );
  expect(appLaunch({ home, reveal })("bare")).toMatchObject({
    args: ["-c", "node server.js"],
    cwd: bare,
  });
});

test("ready 取自 app.yaml 的 health：path 与 timeout；没写 health 时缺省只查端口、30 秒", () => {
  write(
    "h",
    [
      "type: dynamic",
      "dynamic:",
      "  start: node server.js",
      "health:",
      "  path: /health",
      "  timeout: 15s",
    ].join("\n"),
  );
  expect(appLaunch({ home, reveal })("h")).toMatchObject({
    ready: { path: "/health", timeoutMs: 15_000 },
  });
  write("nh", "type: dynamic\ndynamic:\n  start: node server.js");
  expect(appLaunch({ home, reveal })("nh")).toMatchObject({
    ready: { path: null, timeoutMs: 30_000 },
  });
});

// 写成拼接：避免被当成模板字符串占位符
const VAR_REF = "$" + "{YS_LAUNCH_TEST_VAR}";

test("env：密码库引用取明文并带前缀；明文值原样，变量引用不从 Server 的环境展开", () => {
  process.env.YS_LAUNCH_TEST_VAR = "from-server";
  write(
    "e",
    [
      "type: dynamic",
      "dynamic:",
      "  start: node server.js",
      "  env:",
      "  - { name: KEY, secret: news-key }",
      `  - { name: PLAIN, value: "${VAR_REF}" }`,
    ].join("\n"),
  );
  const spec = appLaunch({ home, reveal })("e");
  expect(spec).toMatchObject({
    env: { KEY: "s3cret", PLAIN: VAR_REF },
  });
  delete process.env.YS_LAUNCH_TEST_VAR;
});

test("问题给一句话：密码库条目没了、文件读不了或写坏了、不是 dynamic 应用", () => {
  write(
    "m",
    "type: dynamic\ndynamic:\n  start: x\n  env:\n  - { name: K, secret: gone }",
  );
  expect(appLaunch({ home, reveal })("m")).toContain('secret "gone"');
  expect(appLaunch({ home, reveal })("nope")).toContain("cannot be read");
  write("s", "type: static");
  expect(appLaunch({ home, reveal })("s")).toContain("not dynamic");
  write("bad", "type: dynamic");
  expect(appLaunch({ home, reveal })("bad")).toContain("dynamic.start");
  rmSync(path.join(home, "apps", "bad"), { recursive: true });
  expect(appLaunch({ home, reveal })("bad")).toContain("cannot be read");
});
