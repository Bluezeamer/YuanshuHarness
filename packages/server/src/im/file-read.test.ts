// 读 `file:` 引用：主机与相对路径的解析、目录内的闸门、敏感名、符号链接解析后再判、大小上限、mime 嗅探。
// 用真的 LocalEnv 与真的地址簿（session/address-testkit.ts），文件都在临时目录里。
import {
  closeSync,
  mkdirSync,
  openSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { LocalEnv } from "../env/local.js";
import { YsEnv } from "../env/ys-env.js";
import { makeAddressBook } from "../session/address-testkit.js";
import type { Directory } from "../store/directories.js";
import { LOCAL_ENV_ID, YS_ENV_ID } from "../store/environments.js";
import { createFileReader, IM_FILE_MAX_BYTES } from "./file-read.js";
import type { FileRef } from "./render.js";

const root = makeTmpDir("yuanshu-im-file-read-");

const proj = path.join(root, "proj");
const outside = path.join(root, "outside");
mkdirSync(proj, { recursive: true });
mkdirSync(outside, { recursive: true });

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("png-body"),
]);

const dir = (
  id: string,
  name: string,
  p: string,
  environmentId: string,
): Directory => ({
  id,
  name,
  path: p,
  environmentId,
  createdAt: "t",
});

const LOCAL_DIR = dir("d1", "proj", proj, LOCAL_ENV_ID);
const YS_DIR = dir(YS_ENV_ID, "ys", "/", YS_ENV_ID);

const local = new LocalEnv();
const attachments = path.join(root, "attachments");
const ys = new YsEnv({
  packageDir: path.join(root, "pkg"),
  home: path.join(root, "home"),
  attachmentsDir: attachments,
});

/** 只有 proj 一个可见目录（外加 ys）的地址簿。 */
const reader = () =>
  createFileReader({
    addressBookOf: () =>
      makeAddressBook({
        dirs: [LOCAL_DIR, YS_DIR],
        currentId: LOCAL_DIR.id,
        primaryId: LOCAL_DIR.id,
        envOf: (d) => (d.environmentId === YS_ENV_ID ? ys : local),
        attachmentOwner: "owner1",
      }),
  });

const ref = (p: string, over: Partial<FileRef> = {}): FileRef => ({
  host: "local",
  path: p,
  relative: false,
  label: "",
  ...over,
});

test("成功：目录内的文件读出字节、名字与按魔数识别的 mime", async () => {
  const file = path.join(proj, "x.png");
  writeFileSync(file, PNG);
  const got = await reader()("s1", ref(file));
  expect(got?.bytes.equals(PNG)).toBe(true);
  expect(got?.name).toBe("x.png");
  expect(got?.mime).toBe("image/png");

  // 非图片按扩展名兜底
  writeFileSync(path.join(proj, "note.txt"), "hello");
  const text = await reader()("s1", ref(path.join(proj, "note.txt")));
  expect(text?.mime).toBe("text/plain");
});

test("相对引用：按会话当前目录解析", async () => {
  writeFileSync(path.join(proj, "rel.png"), PNG);
  const got = await reader()(
    "s1",
    ref("rel.png", { host: undefined, relative: true }),
  );
  expect(got?.name).toBe("rel.png");
  expect(got?.bytes.equals(PNG)).toBe(true);
});

test("闸门：目录之外的路径一律 null（即使主机存在、文件也真存在）", async () => {
  const file = path.join(outside, "secret.png");
  writeFileSync(file, PNG);
  expect(await reader()("s1", ref(file))).toBeNull();
  // 相对引用也不能走出目录
  writeFileSync(path.join(proj, "up.png"), PNG);
  expect(
    await reader()(
      "s1",
      ref("../outside/secret.png", { host: undefined, relative: true }),
    ),
  ).toBeNull();
});

test("闸门：目录写成链接时，按真路径同址但地址不同的也拒绝", async () => {
  // 已登记目录 via 是本机真实目录 real 的链接：写 real 的真路径不算「在 via 里」
  const real = path.join(root, "real");
  mkdirSync(real, { recursive: true });
  writeFileSync(path.join(real, "x.png"), PNG);
  const via = path.join(root, "via");
  symlinkSync(real, via);
  const book = makeAddressBook({
    dirs: [dir("dv", "via", via, LOCAL_ENV_ID)],
    currentId: "dv",
    primaryId: "dv",
    envOf: () => local,
  });
  const read = createFileReader({ addressBookOf: () => book });
  expect(await read("s1", ref(path.join(real, "x.png")))).toBeNull();
  expect(await read("s1", ref(path.join(via, "x.png")))).not.toBeNull();
});

test("闸门：主机不存在、裸主机配相对路径都是 null（不抛）", async () => {
  expect(
    await reader()("s1", ref(path.join(proj, "x.png"), { host: "nope" })),
  ).toBeNull();
  // 裸主机 + 相对路径：locate 会抛，读不到
  expect(
    await reader()("s1", ref("x.png", { host: "local", relative: false })),
  ).toBeNull();
});

test("闸门：敏感名的文件一律 null", async () => {
  const env = path.join(proj, ".env");
  writeFileSync(env, "SECRET=1");
  expect(await reader()("s1", ref(env))).toBeNull();
  mkdirSync(path.join(proj, ".ssh"), { recursive: true });
  writeFileSync(path.join(proj, ".ssh", "id_rsa"), "key");
  expect(
    await reader()("s1", ref(path.join(proj, ".ssh", "id_rsa"))),
  ).toBeNull();
});

test("闸门：路径里经过敏感名的目录（哪怕是指向别处的链接）一律 null", async () => {
  // 门牌上写着 .aws、其实是通往普通目录的链接：按地址判敏感，不看链接目标
  mkdirSync(path.join(proj, "plain"), { recursive: true });
  writeFileSync(path.join(proj, "plain", "creds.txt"), "k");
  symlinkSync(path.join(proj, "plain"), path.join(proj, ".aws"));
  expect(
    await reader()("s1", ref(path.join(proj, ".aws", "creds.txt"))),
  ).toBeNull();
});

test("闸门：链接名字无害、指向敏感文件也算敏感", async () => {
  writeFileSync(path.join(proj, ".env"), "SECRET=1");
  symlinkSync(path.join(proj, ".env"), path.join(proj, "innocent.txt"));
  expect(await reader()("s1", ref(path.join(proj, "innocent.txt")))).toBeNull();
});

test("闸门：符号链接解析后仍须在目录内", async () => {
  writeFileSync(path.join(proj, "real.png"), PNG);
  writeFileSync(path.join(outside, "target.png"), PNG);
  symlinkSync(path.join(proj, "real.png"), path.join(proj, "in-link.png"));
  symlinkSync(
    path.join(outside, "target.png"),
    path.join(proj, "out-link.png"),
  );

  const ok = await reader()("s1", ref(path.join(proj, "in-link.png")));
  expect(ok?.bytes.equals(PNG)).toBe(true);
  expect(await reader()("s1", ref(path.join(proj, "out-link.png")))).toBeNull();
});

test("闸门：不存在、不是普通文件、超过上限都 null", async () => {
  expect(await reader()("s1", ref(path.join(proj, "missing.png")))).toBeNull();

  mkdirSync(path.join(proj, "dir.png"), { recursive: true });
  expect(await reader()("s1", ref(path.join(proj, "dir.png")))).toBeNull();

  const big = path.join(proj, "big.bin");
  closeSync(openSync(big, "w"));
  // 稀疏文件：只改大小，不真写 25MB
  truncateSync(big, IM_FILE_MAX_BYTES + 1);
  expect(await reader()("s1", ref(big))).toBeNull();
});

describe("虚拟主机 ys 的附件区", () => {
  test("ys:/attachments/… 落在本会话属主的那一块，算目录内，能读", async () => {
    const day = path.join(attachments, "owner1", "2026-01-01");
    mkdirSync(day, { recursive: true });
    writeFileSync(path.join(day, "ab12cd34-chart.png"), PNG);
    const got = await reader()(
      "s1",
      ref("/attachments/2026-01-01/ab12cd34-chart.png", { host: "ys" }),
    );
    expect(got?.bytes.equals(PNG)).toBe(true);
    // 展示名去掉附件区的随机前缀
    expect(got?.name).toBe("chart.png");
    expect(got?.mime).toBe("image/png");
  });

  test("ys 上不存在的路径是 null", async () => {
    expect(
      await reader()(
        "s1",
        ref("/attachments/2026-01-01/none.png", { host: "ys" }),
      ),
    ).toBeNull();
  });
});
