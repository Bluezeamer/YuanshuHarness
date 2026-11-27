import { beforeEach, expect, test } from "vitest";
import { readClosedHosts, writeClosedHosts } from "./hostPrefs";

const KEY = "ys.rail.hosts";

beforeEach(() => localStorage.clear());

test("折起的主机：没存过是空；存了读回来", () => {
  expect(readClosedHosts().size).toBe(0);
  writeClosedHosts(new Set(["dev1", "dev2"]));
  expect([...readClosedHosts()].sort()).toEqual(["dev1", "dev2"]);
});

test("存坏了、类型不对，当作没有，不抛错", () => {
  for (const raw of ["{oops", "null", '"x"', "[1]", '{"a":1}']) {
    localStorage.setItem(KEY, raw);
    expect(readClosedHosts().size).toBe(0);
  }
});
