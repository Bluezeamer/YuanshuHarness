import { describe, expect, test } from "vitest";
import { fileSetOf, SERVER_EXCLUDES } from "./fileset.js";

const on = (gitignore: string | null, extra?: readonly string[]) => {
  const set = fileSetOf(gitignore, extra);
  const file = (rel: string) => set.excluded(rel, false);
  const dir = (rel: string) => set.excluded(rel, true);
  return { file, dir };
};

test("Server 固定排除：data/ 只排应用根上的，src/data/ 是合法源码", () => {
  const { file, dir } = on("");
  expect(SERVER_EXCLUDES).toContain("/data/");
  expect(dir("data")).toBe(true);
  expect(file("data/feed.json")).toBe(true);
  expect(dir("src/data")).toBe(false);
  expect(file("src/data/seed.json")).toBe(false);
  // 依赖与缓存目录排在任何一层
  expect(dir("node_modules")).toBe(true);
  expect(dir("src/node_modules")).toBe(true);
  expect(dir(".venv")).toBe(true);
  expect(file("src/__pycache__/a.pyc")).toBe(true);
});

test(".env 与 .env.* 被排除（.env.local 也是），别的点文件不排", () => {
  const { file } = on("");
  expect(file(".env")).toBe(true);
  expect(file(".env.local")).toBe(true);
  expect(file("config/.env.production")).toBe(true);
  expect(file(".gitignore")).toBe(false);
  expect(file(".editorconfig")).toBe(false);
  // 示例文件是该分享的
  expect(file(".env.example")).toBe(false);
  expect(file("config/.env.example")).toBe(false);
});

test(".gitignore 的目录规则、通配与否定规则", () => {
  const { file, dir } = on(
    ["# 构建产物", "dist/", "*.log", "!keep.log", "/local.json"].join("\n"),
  );
  expect(dir("dist")).toBe(true);
  expect(file("dist/bundle.js")).toBe(true);
  // 没锚定的目录规则匹配任意一层（与 git 一致）
  expect(dir("src/dist")).toBe(true);
  expect(file("run.log")).toBe(true);
  expect(file("logs/run.log")).toBe(true);
  expect(file("keep.log")).toBe(false);
  expect(file("local.json")).toBe(true);
  expect(file("src/local.json")).toBe(false);
  expect(file("app.yaml")).toBe(false);
});

test(".git 恒为排除，不论规则怎么写", () => {
  const { file, dir } = on("!.git\n!.git/config");
  expect(dir(".git")).toBe(true);
  expect(file(".git/config")).toBe(true);
  // 任何一层的 .git（草稿里的子仓库）都不进应用
  expect(dir("src/.git")).toBe(true);
  expect(file("src/.git/HEAD")).toBe(true);
});

test("嵌套的 .gitignore 不生效：这是约定，只读根目录的那一个文件", () => {
  const { file } = on("");
  // 子目录里的 .gitignore 写在它自己的文件里，不在根目录的文本里出现
  expect(file("src/.gitignore")).toBe(false);
  expect(file("src/build/tmp.js")).toBe(false);
});

describe("extra（调用方补的排除行）", () => {
  test("与固定排除、.gitignore 合并", () => {
    const { file, dir } = on("draft.txt\n", ["/build/", "*.tmp"]);
    expect(dir("build")).toBe(true);
    expect(file("a.tmp")).toBe(true);
    expect(file("draft.txt")).toBe(true);
    expect(dir("data")).toBe(true);
    expect(file("app.yaml")).toBe(false);
  });
});
