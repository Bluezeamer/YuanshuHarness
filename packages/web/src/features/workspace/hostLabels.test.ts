import { expect, test } from "vitest";
import { labelHosts } from "./hostLabels";

const hosts = [
  { id: "server", name: "server" },
  { id: "c1", name: "dev1" },
];

test("主目录所在的主机叫 local，Server 机器不是它时叫 server，其余是连接名", () => {
  expect(labelHosts(hosts, "server").map((h) => h.name)).toEqual([
    "local",
    "dev1",
  ]);
  expect(labelHosts(hosts, "c1").map((h) => h.name)).toEqual([
    "server",
    "local",
  ]);
});

test("没有主目录（工作区还没载入）时都不叫 local", () => {
  expect(labelHosts(hosts, undefined).map((h) => h.name)).toEqual([
    "server",
    "dev1",
  ]);
});
