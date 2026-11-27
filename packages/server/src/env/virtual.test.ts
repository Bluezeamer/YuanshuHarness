import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import { type Db, openDatabase } from "../store/db.js";
import {
  COLLAB_ENV_ID,
  EnvironmentStore,
  YS_ENV_ID,
} from "../store/environments.js";
import { loadMasterKey, SecretStore } from "../store/secrets.js";
import { EnvHub } from "./hub.js";
import { VirtualEnv } from "./virtual.js";
import { YsEnv } from "./ys-env.js";

const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), "yuanshu-virtual-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("VirtualEnv：文件原语落在本机，homedir 是它的根，exec 直接抛错", async () => {
  const root = tempDir();
  const env = new VirtualEnv(root, "any");
  expect(env.id).toBe("any");
  expect(env.kind).toBe("virtual");
  expect(await env.homedir()).toBe(root);

  const file = path.join(root, "sub", "a.txt");
  await env.mkdirp(path.dirname(file));
  await writeFile(file, "hello");
  expect((await env.stat(file))?.isFile).toBe(true);
  expect((await env.lstat(file))?.size).toBe(5);
  expect(
    (await env.readdir(path.join(root, "sub"))).map((e) => e.name),
  ).toEqual(["a.txt"]);
  expect(await env.realpath(file)).toBe(file);
  expect((await env.readFile(file)).toString()).toBe("hello");

  // 写流 + rename 也是本机语义
  const tmp = path.join(root, "sub", "b.tmp");
  const out = await env.writeStream(tmp, { mode: 0o600 });
  out.end("world");
  await once(out, "close");
  await env.rename(tmp, path.join(root, "sub", "b.txt"));
  expect((await readFile(path.join(root, "sub", "b.txt"))).toString()).toBe(
    "world",
  );

  await expect(env.exec("echo hi", root, { onData: () => {} })).rejects.toThrow(
    /This virtual environment does not run commands/,
  );
});

test("EnvHub：ys 是虚拟环境，不进环境列表；本机与未知环境行为不变", () => {
  const dataDir = tempDir();
  const db: Db = openDatabase(dataDir);
  try {
    const environments = new EnvironmentStore(db);
    const secrets = new SecretStore(db, loadMasterKey(dataDir));
    const ys = new YsEnv({
      packageDir: path.join(dataDir, "pkg"),
      home: path.join(dataDir, "home"),
      attachmentsDir: path.join(dataDir, "attachments"),
    });
    const hub = new EnvHub(environments, secrets, undefined, undefined, ys);
    expect(hub.get(YS_ENV_ID)).toBe(ys);
    expect(hub.status(YS_ENV_ID)).toEqual({ id: YS_ENV_ID, state: "virtual" });
    expect(hub.get("local")?.kind).toBe("local");
    expect(hub.get("nope")).toBeNull();
    // 没接配置面时它就不是一台可用的主机
    const bare = new EnvHub(environments, secrets);
    expect(bare.get(YS_ENV_ID)).toBeNull();
    expect(bare.status(YS_ENV_ID)).toBeNull();
    // 虚拟环境不登记进表，所以环境列表里不会出现
    expect(environments.list().map((e) => e.id)).not.toContain(YS_ENV_ID);
  } finally {
    db.close();
  }
});

test("VirtualEnv：id 可以换（协作区也是虚拟主机），其余不变", async () => {
  const root = tempDir();
  const env = new VirtualEnv(root, COLLAB_ENV_ID);
  expect(env.id).toBe(COLLAB_ENV_ID);
  expect(env.kind).toBe("virtual");
  expect(await env.homedir()).toBe(root);
  await expect(env.exec("echo hi", root, { onData: () => {} })).rejects.toThrow(
    /This virtual environment does not run commands/,
  );
});

test("EnvHub：collab 也是虚拟环境，同样不进环境列表", () => {
  const dataDir = tempDir();
  const db: Db = openDatabase(dataDir);
  try {
    const environments = new EnvironmentStore(db);
    const secrets = new SecretStore(db, loadMasterKey(dataDir));
    const collabEnv = new VirtualEnv(
      path.join(dataDir, "collab"),
      COLLAB_ENV_ID,
    );
    const hub = new EnvHub(
      environments,
      secrets,
      undefined,
      undefined,
      undefined,
      collabEnv,
    );
    expect(hub.get(COLLAB_ENV_ID)).toBe(collabEnv);
    expect(hub.status(COLLAB_ENV_ID)).toEqual({
      id: COLLAB_ENV_ID,
      state: "virtual",
    });
    // 没接协作区时它就不是一台可用的主机
    const bare = new EnvHub(environments, secrets);
    expect(bare.get(COLLAB_ENV_ID)).toBeNull();
    expect(bare.status(COLLAB_ENV_ID)).toBeNull();
    expect(environments.list().map((e) => e.id)).not.toContain(COLLAB_ENV_ID);
  } finally {
    db.close();
  }
});
