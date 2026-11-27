import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { YsEnv } from "../env/ys-env.js";
import { type Db, openDatabase } from "../store/db.js";
import { SkillStore } from "../store/skills.js";
import { ysSkillHooks } from "./ys-sync.js";

const md = (name: string, description = "A skill") =>
  `---\nname: ${name}\ndescription: ${description}\n---\nBody\n`;

let root: string;
let db: Db;
let store: SkillStore;
let env: YsEnv;
let removedNames: string[];

beforeEach(() => {
  root = makeTmpDir("yuanshu-ys-sync-");
  db = openDatabase(root);
  const home = path.join(root, "home");
  mkdirSync(path.join(root, "pkg", "skills", "yuanshu"), { recursive: true });
  writeFileSync(path.join(root, "pkg", "skills", "yuanshu", "SKILL.md"), "b");
  store = new SkillStore(db, path.join(home, "skills"));
  removedNames = [];
  env = new YsEnv(
    {
      packageDir: path.join(root, "pkg"),
      home,
      attachmentsDir: path.join(root, "att"),
    },
    ysSkillHooks(store, (n) => {
      removedNames.push(n);
      store.remove(n);
    }),
  );
});
afterEach(() => db.close());

// 写入工具的做法：先建父目录，再写整文件
const put = async (p: string, text: string) => {
  await env.mkdirp(path.posix.dirname(p));
  await env.writeFile(p, text);
};
const names = async (p: string) => (await env.readdir(p)).map((e) => e.name);

describe("经 ys 写技能", () => {
  test("合法的 SKILL.md 登记成本地技能：项目级、无来源", async () => {
    await put("/skills/note/SKILL.md", md("note"));
    const rec = store.get("note");
    expect(rec).toMatchObject({
      scope: "project",
      source: "local",
      origin: null,
      description: "A skill",
    });
    expect(rec?.files.map((f) => f.path)).toEqual(["SKILL.md"]);
    expect(await names("/skills")).toEqual(["note", "yuanshu"]);
  });

  test("前置信息不合规：整次写入被拒，文件没落盘、没登记", async () => {
    await expect(
      env.writeFile("/skills/note/SKILL.md", md("other-name")),
    ).rejects.toThrow(/Invalid SKILL.md for skill "note"/);
    expect(existsSync(path.join(store.skillDir("note"), "SKILL.md"))).toBe(
      false,
    );
    expect(store.get("note")).toBeUndefined();
  });

  test("先写脚本再写 SKILL.md：脚本跟着登记；脚本写好前技能目录不可见", async () => {
    await put("/skills/note/run.sh", "echo hi\n");
    expect(store.get("note")).toBeUndefined();
    expect(await names("/skills")).toEqual(["yuanshu"]);
    await put("/skills/note/SKILL.md", md("note"));
    expect(
      store
        .get("note")
        ?.files.map((f) => f.path)
        .sort(),
    ).toEqual(["SKILL.md", "run.sh"]);
  });

  test("已登记：新文件进清单并改哈希，改 SKILL.md 刷新描述，删文件从清单去掉", async () => {
    await put("/skills/note/SKILL.md", md("note", "First"));
    const h0 = store.get("note")?.hash;
    await put("/skills/note/ref/a.md", "A");
    expect(store.get("note")?.files.map((f) => f.path)).toContain("ref/a.md");
    expect(store.get("note")?.hash).not.toBe(h0);
    await put("/skills/note/SKILL.md", md("note", "Second"));
    expect(store.get("note")?.description).toBe("Second");
    await env.remove("/skills/note/ref/a.md");
    expect(store.get("note")?.files.map((f) => f.path)).toEqual(["SKILL.md"]);
  });

  test("删掉 SKILL.md：记录留着、标成缺失", async () => {
    await put("/skills/note/SKILL.md", md("note"));
    await env.remove("/skills/note/SKILL.md");
    expect(store.get("note")).toMatchObject({ missing: true });
  });

  test("整个技能目录删除：记录与目录一并没了，并通知调用方", async () => {
    await put("/skills/note/SKILL.md", md("note"));
    await env.remove("/skills/note", true);
    expect(store.get("note")).toBeUndefined();
    expect(removedNames).toEqual(["note"]);
  });

  test("流式写入（transfer_files 走这条）写完也登记", async () => {
    await put("/skills/note/SKILL.md", md("note"));
    await env.mkdirp("/skills/note/bin");
    const out = await env.writeStream("/skills/note/bin/tool.sh", {
      mode: 0o755,
    });
    await new Promise<void>((resolve) => out.end("#!/bin/sh\n", resolve));
    expect(store.get("note")?.files).toContainEqual({
      path: "bin/tool.sh",
      mode: 0o755,
    });
  });

  test("流式写 SKILL.md 同样先过前置信息校验：不合规不落盘、不登记；合规照常登记", async () => {
    await env.mkdirp("/skills/note");
    const stream = async (text: string) => {
      const out = await env.writeStream("/skills/note/SKILL.md", {
        exclusive: true,
      });
      await pipeline(Readable.from([Buffer.from(text)]), out);
    };
    await expect(stream(md("other-name"))).rejects.toThrow(/Invalid SKILL.md/);
    expect(existsSync(path.join(store.skillDir("note"), "SKILL.md"))).toBe(
      false,
    );
    expect(store.get("note")).toBeUndefined();
    await stream(md("note"));
    expect(store.get("note")?.description).toBe("A skill");
  });

  test("改名：文件换了路径，目录挪走等于删旧登记新", async () => {
    await put("/skills/note/SKILL.md", md("note"));
    await put("/skills/note/a.md", "A");
    await env.mkdirp("/skills/note/docs");
    await env.rename("/skills/note/a.md", "/skills/note/docs/b.md");
    expect(
      store
        .get("note")
        ?.files.map((f) => f.path)
        .sort(),
    ).toEqual(["SKILL.md", "docs/b.md"]);
    // 挪出整个目录：名字对不上 SKILL.md 里的 name，新目录登记不了；旧记录没了
    await env.rename("/skills/note", "/skills/moved");
    expect(store.get("note")).toBeUndefined();
    expect(store.get("moved")).toBeUndefined();
    expect(removedNames).toEqual(["note"]);
  });

  test("目录整个挪进技能：里面的文件都登记", async () => {
    await put("/skills/note/SKILL.md", md("note"));
    await put("/skills/scratch/x.md", "X");
    await env.rename("/skills/scratch", "/skills/note/extra");
    expect(store.get("note")?.files.map((f) => f.path)).toContain("extra/x.md");
  });
});

describe("ys 里的可见范围：只有清单之内", () => {
  beforeEach(async () => {
    await put("/skills/note/SKILL.md", md("note"));
    await put("/skills/note/ref/a.md", "A");
  });

  test("磁盘上清单之外的文件与目录看不到、读不到", async () => {
    const dir = store.skillDir("note");
    writeFileSync(path.join(dir, "stray.txt"), "S");
    mkdirSync(path.join(dir, "stray-dir"));
    writeFileSync(path.join(dir, "stray-dir", "z.txt"), "Z");
    expect(await names("/skills/note")).toEqual(["SKILL.md", "ref"]);
    expect(await names("/skills/note/ref")).toEqual(["a.md"]);
    expect(await env.stat("/skills/note/stray.txt")).toBeNull();
    expect(await env.stat("/skills/note/stray-dir")).toBeNull();
    await expect(env.readFile("/skills/note/stray.txt")).rejects.toThrow(
      /ENOENT/,
    );
    expect((await env.readFile("/skills/note/ref/a.md")).toString()).toBe("A");
  });

  test("磁盘上没登记的技能目录不出现在 /skills 里", async () => {
    mkdirSync(path.join(store.skillDir("ghost")), { recursive: true });
    writeFileSync(path.join(store.skillDir("ghost"), "SKILL.md"), md("ghost"));
    expect(await names("/skills")).toEqual(["note", "yuanshu"]);
    expect(await env.stat("/skills/ghost")).toBeNull();
  });

  test("内置技能不受过滤", async () => {
    expect((await env.readFile("/skills/yuanshu/SKILL.md")).toString()).toBe(
      "b",
    );
  });
});

describe("observed 不经 ys", () => {
  test("同名的 observed 记录不被 ys 写入改动，目录也不显示", async () => {
    store.register("seen", "project", "env:dev", "Seen", "h", {
      kind: "observed",
      hostId: "dev",
      path: "/x",
    });
    await put("/skills/seen/extra.md", "E");
    expect(store.get("seen")?.files).toEqual([]);
    await env.rename("/skills/seen", "/skills/elsewhere");
    expect(store.get("seen")).toBeDefined();
    expect(await names("/skills")).toEqual(["yuanshu"]);
  });
});
