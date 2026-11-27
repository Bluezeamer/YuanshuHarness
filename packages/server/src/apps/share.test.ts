// 安装预览与命令变化的纯函数：确认的内容就是会执行的内容（明文变量的值不进预览）。
import { describe, expect, test } from "vitest";
import type { Manifest } from "./manifest.js";
import { commandChanges, previewOf } from "./share.js";
import type { AppSpec } from "./spec.js";

const STATIC: Manifest = { type: "static", output: "public", build: null };

const dynamic = (over: {
  build?: string | null;
  start?: string;
  cwd?: string | null;
  env?: { key: string; value?: string; secretId?: string }[];
  health?: string | null;
}): Manifest => ({
  type: "dynamic",
  build:
    over.build === undefined || over.build === null
      ? null
      : { command: over.build },
  run: {
    start: over.start ?? "node server.js",
    cwd: over.cwd === undefined ? null : over.cwd,
    env: over.env ?? [],
  },
  health: {
    path: over.health === undefined ? null : over.health,
    timeoutMs: 30_000,
  },
});

const fields = (from: Manifest, to: Manifest) =>
  commandChanges(from, to).map(
    (c) => `${c.field}:${c.from ?? "-"}→${c.to ?? "-"}`,
  );

describe("commandChanges", () => {
  test("五项各改一次都列出来；没变的不列", () => {
    const from = dynamic({
      build: "npm run build",
      start: "node old.js",
      cwd: "src",
      env: [{ key: "LOG_LEVEL", value: "info" }],
      health: "/health",
    });
    const to = dynamic({
      build: "npm run build -- --minify",
      start: "node new.js",
      cwd: null,
      env: [{ key: "LOG_LEVEL", value: "debug" }],
      health: "/healthz",
    });
    expect(fields(from, to)).toEqual([
      "build:npm run build→npm run build -- --minify",
      "start:node old.js→node new.js",
      "cwd:src→-",
      "env:LOG_LEVEL=info→LOG_LEVEL=debug",
      "health:/health→/healthz",
    ]);
    expect(commandChanges(from, from)).toEqual([]);
  });

  test("env 按名字排序后连成一串，密码库只写 id", () => {
    const from = dynamic({
      env: [
        { key: "B", value: "2" },
        { key: "A", value: "1" },
      ],
    });
    const to = dynamic({
      env: [
        { key: "A", value: "1" },
        { key: "C", secretId: "news-key" },
      ],
    });
    expect(fields(from, to)).toEqual([
      "env:A=1, B=2→A=1, C（密码库：news-key）",
    ]);
    // 只有顺序变了：排序之后一样，不列
    expect(
      commandChanges(
        dynamic({
          env: [
            { key: "A", value: "1" },
            { key: "B", value: "2" },
          ],
        }),
        from,
      ),
    ).toEqual([]);
  });

  test("static ↔ dynamic 照同一规则比：static 没有 start / cwd / env / health，当 null", () => {
    const from = dynamic({
      build: "make",
      start: "node x.js",
      cwd: "src",
      env: [{ key: "A", value: "1" }],
      health: "/health",
    });
    expect(fields(from, STATIC)).toEqual([
      "build:make→-",
      "start:node x.js→-",
      "cwd:src→-",
      "env:A=1→-",
      "health:/health→-",
    ]);
    expect(fields(STATIC, dynamic({}))).toEqual(["start:-→node server.js"]);
    // type 变化不单列：预览里的类型已经写了
    expect(
      commandChanges(STATIC, dynamic({})).some((c) => c.field === "build"),
    ).toBe(false);
  });
});

describe("previewOf", () => {
  const source = {
    url: "github.com/acme/news",
    ref: "main",
    commit: "a".repeat(40),
  };

  test("dynamic：命令、目录、变量名与「明文 / 密码库」、健康检查、来源与体量", () => {
    const spec: AppSpec = {
      name: "news",
      description: "新闻汇总",
      manifest: dynamic({
        build: "npm ci && npm run build",
        start: "node server.js",
        cwd: "src",
        env: [
          { key: "NEWS_API_KEY", secretId: "news-api-key" },
          { key: "LOG_LEVEL", value: "info" },
        ],
        health: "/health",
      }),
    };
    expect(previewOf(spec, source, 12, 4096)).toEqual({
      name: "news",
      description: "新闻汇总",
      type: "dynamic",
      build: "npm ci && npm run build",
      start: "node server.js",
      cwd: "src",
      env: [
        { name: "NEWS_API_KEY", secret: true },
        { name: "LOG_LEVEL", secret: false },
      ],
      health: "/health",
      source,
      files: 12,
      bytes: 4096,
    });
  });

  test("明文变量的值不进预览", () => {
    const spec: AppSpec = {
      name: "news",
      description: "x",
      manifest: dynamic({
        env: [{ key: "TOKEN", value: "s3cret-value" }],
      }),
    };
    const preview = previewOf(spec, source, 1, 1);
    expect(JSON.stringify(preview)).not.toContain("s3cret-value");
    expect(preview.env).toEqual([{ name: "TOKEN", secret: false }]);
  });

  test("static：start / cwd / env / health 都是 null", () => {
    const spec: AppSpec = {
      name: "page",
      description: "页面",
      manifest: { ...STATIC, build: { command: "npm run build" } },
    };
    expect(previewOf(spec, source, 3, 300)).toMatchObject({
      type: "static",
      build: "npm run build",
      start: null,
      cwd: null,
      env: [],
      health: null,
    });
  });
});
