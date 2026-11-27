// 左轨里折起来的主机：记在浏览器里（主机是从工作区推出来的，库里没有它的记录）。
// 读写走 app/localState。
import { localKey, readLocal, writeLocal } from "../../../app/localState";

const KEY = localKey("rail.hosts");

const parse = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null;

export const readClosedHosts = (): Set<string> =>
  new Set(readLocal(KEY, parse) ?? []);

export const writeClosedHosts = (closed: ReadonlySet<string>): void =>
  writeLocal(KEY, [...closed]);
