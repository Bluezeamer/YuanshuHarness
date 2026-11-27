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

test("没连着的主机（inactive）改名规则照旧，标记保留给后面的过滤", () => {
  const withCold = [
    ...hosts,
    { id: "c2", name: "冷机", inactive: true as const },
  ];
  expect(labelHosts(withCold, "server")).toEqual([
    { id: "server", name: "local" },
    { id: "c1", name: "dev1" },
    { id: "c2", name: "冷机", inactive: true },
  ]);
});
