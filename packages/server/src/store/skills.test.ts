import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { SKILL_FILE } from "../skills/spec.js";
import { type Db, openDatabase } from "./db.js";
import { SkillStore } from "./skills.js";

const mkSkill = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}\n`;

let dir: string;
let db: Db;
let store: SkillStore;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "yuanshu-skills-"));
  db = openDatabase(dir);
  store = new SkillStore(db, path.join(dir, "skills"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("skill 库基础", () => {
  test("create 与 list 与 get", () => {
    const r = store.create("test-skill", "global", "local", [
      {
        path: SKILL_FILE,
        content: Buffer.from(mkSkill("test-skill", "A test skill")),
      },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("unreachable");
    expect(r.value.name).toBe("test-skill");
    expect(r.value.description).toBe("A test skill");
    expect(store.list().map((s) => s.name)).toEqual(["test-skill"]);
    expect(store.get("test-skill")?.description).toBe("A test skill");
  });

  test("name 不符规范拒绝 create", () => {
    expect(
      store.create("bad--name", "global", "local", [
        { path: SKILL_FILE, content: Buffer.from(mkSkill("bad--name", "x")) },
      ]).ok,
    ).toBe(false);
    expect(
      store.create("Bad", "global", "local", [
        { path: SKILL_FILE, content: Buffer.from(mkSkill("Bad", "x")) },
      ]).ok,
    ).toBe(false);
  });

  test("SKILL.md 缺 description 拒绝 create", () => {
    const r = store.create("no-desc", "global", "local", [
      { path: SKILL_FILE, content: Buffer.from("---\nname: no-desc\n---\n") },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.error).toContain("description");
  });

  test("writeFile 更新 SKILL.md，refresh 哈希与描述", () => {
    store.create("refresh-test", "project", "local", [
      { path: SKILL_FILE, content: Buffer.from(mkSkill("refresh-test", "v1")) },
    ]);
    const hash1 = store.get("refresh-test")?.hash;
    store.writeFile(
      "refresh-test",
      SKILL_FILE,
      Buffer.from(mkSkill("refresh-test", "v2")),
    );
    const meta = store.get("refresh-test");
    expect(meta?.description).toBe("v2");
    expect(meta?.hash).not.toBe(hash1);
  });

  test("writeFile 校验 SKILL.md，不合规不落盘", () => {
    store.create("write-check", "global", "local", [
      { path: SKILL_FILE, content: Buffer.from(mkSkill("write-check", "ok")) },
    ]);
    const r = store.writeFile(
      "write-check",
      SKILL_FILE,
      Buffer.from("---\nname: write-check\n---\n"), // 缺 description
    );
    expect(r.ok).toBe(false);
    expect(
      readFileSync(path.join(dir, "skills", "write-check", SKILL_FILE), "utf8"),
    ).toContain("ok");
  });

  test("readFile 与 writeFile 支持子目录", () => {
    store.create("subdir", "global", "local", [
      { path: SKILL_FILE, content: Buffer.from(mkSkill("subdir", "test")) },
    ]);
    store.writeFile(
      "subdir",
      "scripts/run.sh",
      Buffer.from("#!/bin/sh\necho ok\n"),
    );
    expect(
      store.readFile("subdir", "scripts/run.sh")?.toString("utf8"),
    ).toContain("echo ok");
  });

  test("清单之外的文件不是内容：不进 files、不进哈希、读不到", () => {
    store.create("manifest", "global", "local", [
      { path: SKILL_FILE, content: Buffer.from(mkSkill("manifest", "test")) },
    ]);
    const before = store.get("manifest");
    // 脚本在技能目录里生成的东西：不在清单里
    mkdirSync(path.join(dir, "skills", "manifest", "__pycache__"));
    writeFileSync(
      path.join(dir, "skills", "manifest", "__pycache__", "x.pyc"),
      "cache",
    );
    writeFileSync(path.join(dir, "skills", "manifest", "notes.tmp"), "tmp");
    expect(store.files("manifest").map((f) => f.path)).toEqual([SKILL_FILE]);
    expect(store.readFile("manifest", "notes.tmp")).toBeNull();
    expect(store.reconcile("manifest", true)?.hash).toBe(before?.hash);
  });

  test("remove 删除库与文件", () => {
    store.create("remove-me", "global", "local", [
      { path: SKILL_FILE, content: Buffer.from(mkSkill("remove-me", "bye")) },
    ]);
    expect(store.remove("remove-me")).toBe(true);
    expect(store.get("remove-me")).toBeUndefined();
    expect(store.remove("remove-me")).toBe(false);
  });
});

describe("多文件与体量上限", () => {
  test("多文件一起 create，哈希不同于单 SKILL.md", () => {
    const base = [
      { path: SKILL_FILE, content: Buffer.from(mkSkill("multi", "multi")) },
    ];
    store.create("single", "global", "local", base);
    const hash1 = store.get("single")?.hash;
    store.create("multi", "global", "local", [
      ...base,
      { path: "assets/data.json", content: Buffer.from('{"k":"v"}') },
    ]);
    expect(store.get("multi")?.hash).not.toBe(hash1);
  });

  test("文件数或总大小超限拒绝 create", () => {
    const files = [
      { path: SKILL_FILE, content: Buffer.from(mkSkill("big", "big")) },
    ];
    for (let i = 0; i < 210; i++)
      files.push({ path: `f${i}.txt`, content: Buffer.from("x") });
    expect(store.create("big", "global", "local", files).ok).toBe(false);
  });
});

const md = (name: string, description = "d") =>
  Buffer.from(mkSkill(name, description));
const root = (name: string) => path.join(dir, "skills", name);

describe("文件清单与权限位", () => {
  test("create 记下每个文件的权限位并原样写到磁盘（不受 umask 收窄）", () => {
    const r = store.create("modes", "global", "local", [
      { path: SKILL_FILE, content: md("modes") },
      {
        path: "scripts/run.sh",
        content: Buffer.from("#!/bin/sh\n"),
        mode: 0o755,
      },
    ]);
    expect(r.ok && r.value.files).toEqual([
      { path: SKILL_FILE, mode: 0o644 },
      { path: "scripts/run.sh", mode: 0o755 },
    ]);
    expect(
      statSync(path.join(root("modes"), "scripts", "run.sh")).mode & 0o777,
    ).toBe(0o755);
    expect(
      store.files("modes").find((f) => f.path === "scripts/run.sh")?.mode,
    ).toBe(0o755);
  });

  test("writeFile 把新文件登记进清单；removeFile 去掉", () => {
    store.create("reg", "global", "local", [
      { path: SKILL_FILE, content: md("reg") },
    ]);
    const hash0 = store.get("reg")?.hash;
    store.writeFile("reg", "scripts/a.py", Buffer.from("print(1)\n"));
    expect(
      store
        .get("reg")
        ?.files.map((f) => f.path)
        .sort(),
    ).toEqual([SKILL_FILE, "scripts/a.py"]);
    expect(store.get("reg")?.hash).not.toBe(hash0);
    store.removeFile("reg", "scripts/a.py");
    expect(store.get("reg")?.files.map((f) => f.path)).toEqual([SKILL_FILE]);
    expect(store.get("reg")?.hash).toBe(hash0);
  });

  test("noteWritten：经 ys 写出来的文件登记进清单，权限位取磁盘上的", () => {
    store.create("ysw", "global", "local", [
      { path: SKILL_FILE, content: md("ysw") },
    ]);
    const f = path.join(root("ysw"), "tools", "go.sh");
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, "#!/bin/sh\n");
    chmodSync(f, 0o750);
    store.noteWritten("ysw", "tools/go.sh");
    expect(store.get("ysw")?.files).toContainEqual({
      path: "tools/go.sh",
      mode: 0o750,
    });
    // 不存在的文件、不合法的路径、没登记的技能：都不动
    store.noteWritten("ysw", "nope.txt");
    writeFileSync(path.join(dir, "skills", "sibling.txt"), "x");
    store.noteWritten("ysw", "../sibling.txt");
    expect(store.noteWritten("ghost", "a")).toBeUndefined();
    expect(store.get("ysw")?.files).toHaveLength(2);
  });
});

describe("对账：清单里的文件在磁盘上变了", () => {
  test("被改（bash 之类）按内容哈希发现，描述跟着变", () => {
    store.create("drift", "global", "local", [
      { path: SKILL_FILE, content: md("drift", "v1") },
    ]);
    const h0 = store.get("drift")?.hash;
    writeFileSync(path.join(root("drift"), SKILL_FILE), md("drift", "v2"));
    // 间隔内不重读（运行前每次都会问一遍）；force 或过了间隔才读
    store.reconcile("drift", true);
    expect(store.get("drift")?.hash).not.toBe(h0);
    expect(store.get("drift")?.description).toBe("v2");
  });

  test("被删的文件从内容里去掉；SKILL.md 没了则标缺失而不是丢记录", () => {
    store.create("gone", "global", "local", [
      { path: SKILL_FILE, content: md("gone") },
      { path: "extra.md", content: Buffer.from("x") },
    ]);
    rmSync(path.join(root("gone"), "extra.md"));
    expect(store.reconcile("gone", true)?.files.map((f) => f.path)).toEqual([
      SKILL_FILE,
    ]);
    expect(store.get("gone")?.missing).toBe(false);
    rmSync(path.join(root("gone"), SKILL_FILE));
    const r = store.reconcile("gone", true);
    expect(r?.missing).toBe(true);
    expect(r?.description).toBe("d");
    // 记录与清单都还在：SKILL.md 回来后（比如用户从备份拷回）就自然恢复
    expect(r?.files.map((f) => f.path)).toContain(SKILL_FILE);
    expect(store.list().find((x) => x.name === "gone")?.missing).toBe(true);
  });

  test("权限位被 chmod 改了：清单跟着更新", () => {
    store.create("chm", "global", "local", [
      { path: SKILL_FILE, content: md("chm") },
      { path: "run.sh", content: Buffer.from("x"), mode: 0o644 },
    ]);
    const before = store.get("chm")?.hash;
    chmodSync(path.join(root("chm"), "run.sh"), 0o755);
    const after = store.reconcile("chm", true);
    expect(after?.files.find((f) => f.path === "run.sh")?.mode).toBe(0o755);
    // 可执行位算内容：远端副本据此知道要重新拷
    expect(after?.hash).not.toBe(before);
    // 其余权限位不算
    chmodSync(path.join(root("chm"), "run.sh"), 0o700);
    expect(store.reconcile("chm", true)?.hash).toBe(after?.hash);
  });

  test("没变就不重读：清单文件的戳相同，对账什么都不做", () => {
    store.create("same", "global", "local", [
      { path: SKILL_FILE, content: md("same", "from-file") },
    ]);
    store.reconcile("same", true);
    // 库里的描述被改成别的值：文件没动，对账就不该去重读文件把它改回来
    db.prepare(
      "UPDATE skills SET description = 'untouched' WHERE name = ?",
    ).run("same");
    expect(store.reconcile("same", true)?.description).toBe("untouched");
    // 文件一动，就读
    writeFileSync(path.join(root("same"), SKILL_FILE), md("same", "changed"));
    expect(store.reconcile("same", true)?.description).toBe("changed");
  });
});

describe("经 ys 写出的技能：registerLocal", () => {
  test("目录里有合法的 SKILL.md：登记成本地技能，目录里（点开头与 node_modules 之外）的文件算内容", () => {
    const d = root("mine");
    mkdirSync(path.join(d, "scripts"), { recursive: true });
    mkdirSync(path.join(d, "node_modules", "x"), { recursive: true });
    writeFileSync(path.join(d, SKILL_FILE), md("mine"));
    writeFileSync(path.join(d, "scripts", "a.sh"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    writeFileSync(path.join(d, "node_modules", "x", "i.js"), "x");
    writeFileSync(path.join(d, ".cache"), "x");
    const r = store.registerLocal("mine");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      source: "local",
      scope: "project",
      origin: null,
      version: null,
      pristineHash: null,
    });
    expect(r.value.files.map((f) => f.path).sort()).toEqual([
      SKILL_FILE,
      "scripts/a.sh",
    ]);
  });

  test("SKILL.md 不合法或名字保留：不登记", () => {
    const bad = root("bad-md");
    mkdirSync(bad, { recursive: true });
    writeFileSync(path.join(bad, SKILL_FILE), "---\nname: bad-md\n---\n");
    expect(store.registerLocal("bad-md").ok).toBe(false);
    const reserved = root("yuanshu-mine");
    mkdirSync(reserved, { recursive: true });
    writeFileSync(path.join(reserved, SKILL_FILE), md("yuanshu-mine"));
    const r = store.registerLocal("yuanshu-mine");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("yuanshu");
    expect(store.get("yuanshu-mine")).toBeUndefined();
  });

  test("已登记的同名技能：拒绝", () => {
    store.create("dup", "global", "local", [
      { path: SKILL_FILE, content: md("dup") },
    ]);
    expect(store.registerLocal("dup").ok).toBe(false);
  });
});

describe("来源与「已修改」的基线", () => {
  const git = { kind: "git" as const, url: "https://example.com/r.git" };
  test("git / npm 安装与更新时记下 pristineHash；dir 与本地不记", () => {
    const r = store.create(
      "tracked",
      "project",
      "x",
      [{ path: SKILL_FILE, content: md("tracked") }],
      { origin: git, version: "v1" },
    );
    expect(r.ok && r.value.pristineHash).toBe(r.ok ? r.value.hash : null);
    expect(store.get("tracked")?.pristineHash).toBe(store.get("tracked")?.hash);
    store.create("local1", "project", "local", [
      { path: SKILL_FILE, content: md("local1") },
    ]);
    expect(store.get("local1")?.pristineHash).toBeNull();
    store.create(
      "fromdir",
      "project",
      "x",
      [{ path: SKILL_FILE, content: md("fromdir") }],
      { origin: { kind: "dir", path: "/x" } },
    );
    expect(store.get("fromdir")?.pristineHash).toBeNull();
  });

  test("改过之后 hash 与 pristineHash 不同；更新（replace）后重新对齐", () => {
    store.create(
      "tr2",
      "project",
      "x",
      [{ path: SKILL_FILE, content: md("tr2", "a") }],
      { origin: git, version: "v1" },
    );
    writeFileSync(path.join(root("tr2"), SKILL_FILE), md("tr2", "edited"));
    const r = store.reconcile("tr2", true);
    expect(r?.hash).not.toBe(r?.pristineHash);
    const up = store.replace(
      "tr2",
      [{ path: SKILL_FILE, content: md("tr2", "b") }],
      { version: "v2" },
    );
    expect(up.ok && up.value.hash).toBe(up.ok ? up.value.pristineHash : null);
  });
});

describe("保留名与脚本档位", () => {
  test("yuanshu 开头的名字不能建", () => {
    const r = store.create("yuanshu-x", "global", "local", [
      { path: SKILL_FILE, content: md("yuanshu-x") },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("yuanshu");
  });

  test("scripts 档位缺省 allow，可改成 ask", () => {
    store.create("pol", "global", "local", [
      { path: SKILL_FILE, content: md("pol") },
    ]);
    expect(store.get("pol")?.scripts).toBe("allow");
    store.setScripts("pol", "ask");
    expect(store.get("pol")?.scripts).toBe("ask");
  });

  test("remove 连目录里清单之外的东西一起删", () => {
    store.create("rm2", "global", "local", [
      { path: SKILL_FILE, content: md("rm2") },
    ]);
    writeFileSync(path.join(root("rm2"), "gen.bin"), "x");
    expect(store.remove("rm2")).toBe(true);
    expect(existsSync(root("rm2"))).toBe(false);
  });
});

describe("内置技能：随包、只读，库里只有启用开关", () => {
  let pkg: string;
  let built: SkillStore;
  const pkgSkill = (name: string, description: string, extra?: string) => {
    mkdirSync(path.join(pkg, name), { recursive: true });
    writeFileSync(path.join(pkg, name, SKILL_FILE), mkSkill(name, description));
    if (extra) writeFileSync(path.join(pkg, name, "ref.md"), extra);
  };
  beforeEach(() => {
    pkg = path.join(dir, "pkg-skills");
    pkgSkill("yuanshu", "总览");
    pkgSkill("yuanshu-capabilities", "装能力", "details");
    built = new SkillStore(db, path.join(dir, "skills"), pkg);
    built.ensureBuiltin();
  });

  test("包里的登记成全局、缺省启用的行，内容读自包目录，不进库目录", () => {
    expect(built.list().map((r) => r.name)).toEqual([
      "yuanshu",
      "yuanshu-capabilities",
    ]);
    const r = built.get("yuanshu-capabilities");
    expect(r).toMatchObject({
      scope: "global",
      source: "builtin",
      enabled: true,
      description: "装能力",
      origin: null,
      missing: false,
    });
    expect(r?.files.map((f) => f.path).sort()).toEqual(["SKILL.md", "ref.md"]);
    expect(built.readFile("yuanshu-capabilities", "ref.md")?.toString()).toBe(
      "details",
    );
    expect(built.skillDir("yuanshu")).toBe(path.join(pkg, "yuanshu"));
    expect(existsSync(path.join(dir, "skills", "yuanshu"))).toBe(false);
  });

  test("再对账：启用开关保留，包里内容变了描述与哈希跟着变；包里没了的行删掉，包目录不动", () => {
    built.setEnabled("yuanshu", false);
    const before = built.get("yuanshu-capabilities")?.hash;
    pkgSkill("yuanshu-capabilities", "新描述", "changed");
    built.ensureBuiltin();
    expect(built.get("yuanshu")?.enabled).toBe(false);
    expect(built.get("yuanshu-capabilities")).toMatchObject({
      description: "新描述",
      enabled: true,
    });
    expect(built.get("yuanshu-capabilities")?.hash).not.toBe(before);
    rmSync(path.join(pkg, "yuanshu"), { recursive: true });
    built.ensureBuiltin();
    expect(built.get("yuanshu")).toBeUndefined();
    expect(built.list().map((r) => r.name)).toEqual(["yuanshu-capabilities"]);
  });

  test("内容只读：写文件、去文件、整体替换都拒绝，remove 只删登记、不碰包目录", () => {
    const md = readFileSync(path.join(pkg, "yuanshu", SKILL_FILE), "utf8");
    // 合法的新文件也不行（内容在包里，写进去会改到包目录）
    expect(
      built.writeFile("yuanshu-capabilities", "new.md", Buffer.from("x")).ok,
    ).toBe(false);
    expect(existsSync(path.join(pkg, "yuanshu-capabilities", "new.md"))).toBe(
      false,
    );
    expect(built.writeFile("yuanshu", SKILL_FILE, Buffer.from("x")).ok).toBe(
      false,
    );
    expect(built.removeFile("yuanshu-capabilities", "ref.md").ok).toBe(false);
    expect(
      built.replace(
        "yuanshu",
        [{ path: SKILL_FILE, content: Buffer.from(md) }],
        { version: null },
      ).ok,
    ).toBe(false);
    expect(built.remove("yuanshu-capabilities")).toBe(true);
    expect(existsSync(path.join(pkg, "yuanshu-capabilities", "ref.md"))).toBe(
      true,
    );
    expect(readFileSync(path.join(pkg, "yuanshu", SKILL_FILE), "utf8")).toBe(
      md,
    );
  });

  test("随包的真实内置技能都合规，且就是约定的两个", () => {
    const real = new SkillStore(
      db,
      path.join(dir, "skills2"),
      fileURLToPath(new URL("../../ys/skills", import.meta.url)),
    );
    real.ensureBuiltin();
    expect(real.list().map((r) => r.name)).toEqual(
      expect.arrayContaining(["yuanshu", "yuanshu-capabilities"]),
    );
    for (const r of real.list()) {
      expect(r.missing).toBe(false);
      expect(r.description.length).toBeGreaterThan(20);
    }
  });

  test("包里的内置技能不合规：启动时直接报错（打包错误）", () => {
    writeFileSync(path.join(pkg, "yuanshu", SKILL_FILE), "没有前置信息");
    expect(() => built.ensureBuiltin()).toThrowError(/yuanshu 不合规/);
  });

  test("没给包目录（测试、不带内置技能）：ensureBuiltin 什么也不做", () => {
    const other = mkdtempSync(path.join(tmpdir(), "yuanshu-skills-"));
    const db2 = openDatabase(other);
    try {
      const plain = new SkillStore(db2, path.join(other, "skills"));
      plain.ensureBuiltin();
      expect(plain.list()).toEqual([]);
    } finally {
      db2.close();
      rmSync(other, { recursive: true, force: true });
    }
  });
});
