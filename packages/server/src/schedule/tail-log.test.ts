// 只留尾部的运行日志：超过上限丢头部、文件带丢弃字节数的提示、起始就有文件。
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { TailLog } from "./tail-log.js";

const fileIn = () => path.join(makeTmpDir("yuanshu-tail-"), "runs", "r1.log");

test("创建时文件就存在；写入后关闭落盘", () => {
  const file = fileIn();
  const log = new TailLog(file);
  expect(readFileSync(file, "utf8")).toBe("");
  log.write(Buffer.from("hello\n"));
  log.write(Buffer.from("world\n"));
  log.close();
  expect(readFileSync(file, "utf8")).toBe("hello\nworld\n");
  expect(log.text(500)).toBe("hello\nworld");
});

test("超过上限只留尾部，文件头写明丢掉了多少字节", () => {
  const file = fileIn();
  const log = new TailLog(file, 10);
  log.write(Buffer.from("0123456789"));
  log.write(Buffer.from("abcde"));
  log.close();
  expect(readFileSync(file, "utf8")).toBe(
    "[5 earlier bytes dropped]\n56789abcde",
  );
  expect(log.text(500)).toBe("56789abcde");
});

test("sync 不等定时器就落盘", () => {
  const file = fileIn();
  const log = new TailLog(file);
  log.write(Buffer.from("now\n"));
  log.sync();
  expect(readFileSync(file, "utf8")).toBe("now\n");
  log.close();
});

test("text 取末尾 max 个字符", () => {
  const log = new TailLog(fileIn());
  log.write(Buffer.from("abcdefghij\n"));
  expect(log.text(4)).toBe("ghij");
  log.close();
});
