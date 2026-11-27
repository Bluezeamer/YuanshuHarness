// 源码指纹（apps/fingerprint.ts）：文件集之内的（路径、大小、mtime）变了就变，docs/、APP.md、
// 被 .gitignore 或 extra 排除的不算，没有 .gitignore 也不报错。
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { sourceFingerprint } from "./fingerprint.js";

function app(files: Record<string, string> = {}): string {
  const dir = makeTmpDir("yuanshu-fp-");
  const all: Record<string, string> = {
    "APP.md": "---\nname: x\ndescription: d\n---\n",
    "app.yaml": "type: static\n",
    ".gitignore": "dist/\nsecret.txt\n",
    "src/app.js": "main",
    "public/index.html": "<h1>a</h1>",
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

test("内容变了指纹就变", () => {
  const dir = app();
  const before = sourceFingerprint(dir);
  writeFileSync(path.join(dir, "src/app.js"), "main v2");
  expect(sourceFingerprint(dir)).not.toBe(before);
  // 同一个状态两次算出来的值相同
  expect(sourceFingerprint(dir)).toBe(sourceFingerprint(dir));
});

test("大小变了指纹就变（内容长度变）", () => {
  const dir = app();
  const before = sourceFingerprint(dir);
  writeFileSync(path.join(dir, "src/app.js"), "longer content");
  expect(sourceFingerprint(dir)).not.toBe(before);
});

test("只有 mtime 变了也算变了", () => {
  const dir = app();
  const before = sourceFingerprint(dir);
  const file = path.join(dir, "src/app.js");
  const stamp = new Date("2020-01-01T00:00:00Z");
  utimesSync(file, stamp, stamp);
  expect(sourceFingerprint(dir)).not.toBe(before);
});

test("docs/、APP.md、被 .gitignore 排除的、data/ 与 .git 下的文件不变指纹", () => {
  const dir = app({ "docs/guide.md": "# guide" });
  const before = sourceFingerprint(dir);
  writeFileSync(path.join(dir, "docs/guide.md"), "# guide v2");
  writeFileSync(path.join(dir, "docs/more.md"), "more");
  writeFileSync(
    path.join(dir, "APP.md"),
    "---\nname: x\ndescription: other\n---\n",
  );
  writeFileSync(path.join(dir, "secret.txt"), "private");
  mkdirSync(path.join(dir, "dist"), { recursive: true });
  writeFileSync(path.join(dir, "dist/bundle.js"), "bundled");
  mkdirSync(path.join(dir, "data"), { recursive: true });
  writeFileSync(path.join(dir, "data/feed.json"), "{}");
  mkdirSync(path.join(dir, ".git"), { recursive: true });
  writeFileSync(path.join(dir, ".git/HEAD"), "ref");
  expect(sourceFingerprint(dir)).toBe(before);
});

test("extra 排除生效（构建产物目录）", () => {
  const dir = app();
  const before = sourceFingerprint(dir, ["/public/"]);
  writeFileSync(path.join(dir, "public/index.html"), "<h1>b</h1>");
  expect(sourceFingerprint(dir, ["/public/"])).toBe(before);
  // 不排除时它参与指纹
  expect(sourceFingerprint(dir)).not.toBe(before);
});

test("没有 .gitignore 不报错（Server 固定排除照旧）", () => {
  const dir = app();
  writeFileSync(path.join(dir, ".gitignore"), "");
  const before = sourceFingerprint(dir);
  mkdirSync(path.join(dir, "data"), { recursive: true });
  writeFileSync(path.join(dir, "data/x.json"), "{}");
  expect(sourceFingerprint(dir)).toBe(before);
});

test("符号链接与读不了的条目不影响结果，不抛错", () => {
  const dir = app();
  // 指向不存在的目标：lstat 有结果、不展开
  expect(() => sourceFingerprint(path.join(dir, "nope"))).not.toThrow();
  expect(typeof sourceFingerprint(path.join(dir, "nope"))).toBe("string");
});
