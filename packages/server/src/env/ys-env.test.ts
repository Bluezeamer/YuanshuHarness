import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { beforeEach, describe, expect, test } from "vitest";
import { makeTmpDir } from "../../test/support/tmp-registry.js";
import { LocalEnv } from "./local.js";
import { transfer } from "./transfer.js";
import { mergeYsHooks, YsEnv } from "./ys-env.js";
import type { YsLayout } from "./ys-map.js";

let root = "";
let layout: YsLayout;
let env: YsEnv;
let outside = "";

const put = (file: string, text = "x") => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};

beforeEach(() => {
  root = makeTmpDir("yuanshu-ys-");
  outside = path.join(root, "outside");
  layout = {
    packageDir: path.join(root, "pkg"),
    home: path.join(root, "home"),
    attachmentsDir: path.join(root, "data", "attachments"),
  };
  mkdirSync(layout.home, { recursive: true });
  put(path.join(outside, "secret.txt"), "TOP-SECRET");
  put(path.join(layout.packageDir, "README.md"), "# ys");
  put(path.join(layout.packageDir, "docs", "model", "a.md"), "doc");
  put(path.join(layout.packageDir, "skills", "yuanshu", "SKILL.md"), "builtin");
  env = new YsEnv(layout);
});

const names = async (p: string) => (await env.readdir(p)).map((e) => e.name);
const code = async (f: () => Promise<unknown>) =>
  f().then(
    () => "ok",
    (e: NodeJS.ErrnoException) => e.code ?? e.message,
  );

describe("读：目录与文件", () => {
  test("根：目录一律列出，文件只在真实文件存在时列", async () => {
    expect(await names("/")).toEqual([
      "README.md",
      "docs",
      "skills",
      "workflows",
      "apps",
      "attachments",
    ]);
    put(path.join(layout.home, "AGENTS.md"), "g");
    expect(await names("/")).toContain("AGENTS.md");
  });

  test("文档与内置技能可读，虚拟路径内的 .. 不会越界", async () => {
    expect((await env.readFile("/README.md")).toString()).toBe("# ys");
    expect((await env.readFile("/docs/model/a.md")).toString()).toBe("doc");
    expect((await env.readFile("/skills/yuanshu/SKILL.md")).toString()).toBe(
      "builtin",
    );
    expect(await env.stat("/docs/../../../etc/passwd")).toBeNull();
  });

  test("/skills 叠加：内置在前后按名排序，用户目录里占用保留名的看不见", async () => {
    put(path.join(layout.home, "skills", "pdf", "SKILL.md"));
    put(path.join(layout.home, "skills", "yuanshu-fake", "SKILL.md"));
    expect(await names("/skills")).toEqual(["pdf", "yuanshu"]);
    expect(await env.stat("/skills/yuanshu-fake/SKILL.md")).toBeNull();
    expect((await env.stat("/skills/pdf/SKILL.md"))?.isFile).toBe(true);
  });

  test("不存在的东西：stat 为 null，读与列抛 ENOENT", async () => {
    expect(await env.stat("/nope")).toBeNull();
    expect(await code(() => env.readFile("/docs/none.md"))).toBe("ENOENT");
    expect(await code(() => env.readdir("/workflows/none"))).toBe("ENOENT");
  });

  test("附件：属主下的文件可读，/attachments 本身不枚举属主", async () => {
    put(path.join(layout.attachmentsDir, "o1", "2026-11-21", "a.txt"), "att");
    put(path.join(layout.attachmentsDir, "o2", "2026-11-21", "b.txt"), "other");
    expect(await names("/attachments")).toEqual([]);
    expect(await names("/attachments/o1")).toEqual(["2026-11-21"]);
    expect(
      (await env.readFile("/attachments/o1/2026-11-21/a.txt")).toString(),
    ).toBe("att");
  });
});

describe("写：只许可写的挂载", () => {
  test("写技能与工作流落在用户目录；建目录同理", async () => {
    await env.mkdirp("/skills/mine");
    await env.writeFile("/skills/mine/SKILL.md", "hi");
    expect(
      readFileSync(
        path.join(layout.home, "skills", "mine", "SKILL.md"),
        "utf8",
      ),
    ).toBe("hi");
    await env.mkdirp("/workflows");
    await env.writeFile("/workflows/w.js", "1");
    await env.writeFile("/AGENTS.md", "rules");
    expect(readFileSync(path.join(layout.home, "AGENTS.md"), "utf8")).toBe(
      "rules",
    );
  });

  test.each([
    ["随包 README", "/README.md"],
    ["文档", "/docs/model/a.md"],
    ["内置技能", "/skills/yuanshu/SKILL.md"],
    ["保留名下新建", "/skills/yuanshu-new/SKILL.md"],
    ["附件", "/attachments/o1/2026-11-21/a.txt"],
    ["未知顶层", "/other.txt"],
  ])("拒绝写 %s（EACCES，原因写明）", async (_n, p) => {
    expect(await code(() => env.writeFile(p, "x"))).toBe("EACCES");
    expect(await code(() => env.mkdirp(p))).toBe("EACCES");
    expect(await code(() => env.remove(p, true))).toBe("EACCES");
  });

  test("根是合成的：不能写不能删，但 mkdirp 已在的根不报错（write 工具写 /AGENTS.md 前先建它的父目录）", async () => {
    // 全新安装上 ysHome 还不存在：mkdirp 根把它建出来，之后 /AGENTS.md 才写得进去
    rmSync(layout.home, { recursive: true });
    await env.mkdirp("/");
    expect(existsSync(layout.home)).toBe(true);
    await env.writeFile("/AGENTS.md", "x");
    expect(await code(() => env.writeFile("/", "x"))).toBe("EACCES");
    expect(await code(() => env.remove("/", true))).toBe("EACCES");
    expect(await code(() => env.mkdirp("/other"))).toBe("EACCES");
  });

  test("覆盖 /AGENTS.md：同目录临时文件写完再 rename 过去（transfer 的做法）", async () => {
    put(path.join(layout.home, "AGENTS.md"), "old");
    const tmp = "/.AGENTS.md.1a2b3c4d.part";
    await env.writeFile(tmp, "new");
    await env.rename(tmp, "/AGENTS.md");
    expect(readFileSync(path.join(layout.home, "AGENTS.md"), "utf8")).toBe(
      "new",
    );
    expect(await names("/")).not.toContain(".AGENTS.md.1a2b3c4d.part");
    // 临时名只借给 AGENTS.md：改名到别的只读位置照旧拒绝
    await env.writeFile(tmp, "x");
    expect(await code(() => env.rename(tmp, "/README.md"))).toBe("EACCES");
  });

  test("transfer_files 覆盖 /AGENTS.md 与 /skills 下的文件都成功（落地用临时文件加 rename）", async () => {
    put(path.join(layout.home, "AGENTS.md"), "old");
    put(path.join(layout.home, "skills", "a", "SKILL.md"), "old");
    const from = put(path.join(root, "src", "f.md"), "fresh");
    const local = new LocalEnv();
    for (const [to, real] of [
      ["/AGENTS.md", path.join(layout.home, "AGENTS.md")],
      ["/skills/a/SKILL.md", path.join(layout.home, "skills", "a", "SKILL.md")],
    ] as const) {
      await transfer(
        { env: local, path: from },
        { env, path: to },
        { overwrite: true },
      );
      expect(readFileSync(real, "utf8")).toBe("fresh");
    }
    expect(await names("/")).not.toContain(".AGENTS.md");
  });

  test("改名只能在同一个可写子树内", async () => {
    put(path.join(layout.home, "skills", "a", "SKILL.md"));
    put(path.join(layout.home, "workflows", "w.js"));
    await env.rename("/skills/a/SKILL.md", "/skills/a/OLD.md");
    expect(await names("/skills/a")).toEqual(["OLD.md"]);
    expect(
      await code(() => env.rename("/skills/a/OLD.md", "/workflows/o.js")),
    ).toBe("EACCES");
    expect(
      await code(() => env.rename("/docs/model/a.md", "/skills/a/x")),
    ).toBe("EACCES");
  });

  test("删除：可写处可删，整个技能库与工作流目录不许一把删", async () => {
    put(path.join(layout.home, "skills", "a", "SKILL.md"));
    await env.remove("/skills/a", true);
    expect(await names("/skills")).toEqual(["yuanshu"]);
    expect(await code(() => env.remove("/skills", true))).toBe("EACCES");
    mkdirSync(path.join(layout.home, "workflows"), { recursive: true });
    expect(await code(() => env.remove("/workflows", true))).toBe("EACCES");
  });
});

describe("符号链接逃出挂载范围一律拒绝", () => {
  const link = (at: string, to: string) => {
    mkdirSync(path.dirname(at), { recursive: true });
    symlinkSync(to, at);
  };

  test("目录链接指向范围外：读、列、写都当不存在或拒绝", async () => {
    link(path.join(layout.home, "skills", "evil"), outside);
    expect(await env.stat("/skills/evil/secret.txt")).toBeNull();
    expect(await code(() => env.readFile("/skills/evil/secret.txt"))).toBe(
      "ENOENT",
    );
    expect(await code(() => env.readdir("/skills/evil"))).toBe("ENOENT");
    expect(await env.realpath("/skills/evil/secret.txt")).toBeNull();
    // 不跟随的操作也不能经过逃出去的目录链接：lstat 当不存在，删除拒绝，范围外的文件原样在
    expect(await env.lstat("/skills/evil/secret.txt")).toBeNull();
    expect(await code(() => env.remove("/skills/evil/secret.txt"))).toBe(
      "EACCES",
    );
    expect(readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe(
      "TOP-SECRET",
    );
    expect(await code(() => env.writeFile("/skills/evil/new.txt", "x"))).toBe(
      "EACCES",
    );
  });

  test("文件链接指向范围外", async () => {
    link(
      path.join(layout.home, "skills", "a", "leak.txt"),
      path.join(outside, "secret.txt"),
    );
    expect(await code(() => env.readFile("/skills/a/leak.txt"))).toBe("ENOENT");
    // lstat 不跟随，能看到这是个链接；readlink 不给目标原文
    expect((await env.lstat("/skills/a/leak.txt"))?.isSymlink).toBe(true);
    expect(await env.readlink("/skills/a/leak.txt")).toBeNull();
  });

  test("悬空链接指向范围外：写入会在范围外创建文件，必须拒绝", async () => {
    const target = path.join(outside, "created.txt");
    link(path.join(layout.home, "skills", "a", "dangling"), target);
    expect(await code(() => env.writeFile("/skills/a/dangling", "x"))).toBe(
      "EACCES",
    );
    expect(await code(() => env.mkdirp("/skills/a/dangling/sub"))).toBe(
      "EACCES",
    );
  });

  test("单文件挂载的链接指向 ysHome 之外", async () => {
    link(path.join(layout.home, "AGENTS.md"), path.join(outside, "secret.txt"));
    expect(await code(() => env.readFile("/AGENTS.md"))).toBe("ENOENT");
    expect(await code(() => env.writeFile("/AGENTS.md", "x"))).toBe("EACCES");
  });

  test("范围内的链接照常可用，realpath 给回虚拟路径", async () => {
    put(path.join(layout.home, "skills", "a", "real.md"), "in");
    link(path.join(layout.home, "skills", "a", "alias.md"), "real.md");
    expect((await env.readFile("/skills/a/alias.md")).toString()).toBe("in");
    expect(await env.realpath("/skills/a/alias.md")).toBe("/skills/a/real.md");
    // 链接目标原文是真实路径，范围内的链接也不给
    expect(await env.readlink("/skills/a/alias.md")).toBeNull();
  });

  test("ysHome 本身是符号链接（如容器里指向数据卷）：不受影响", async () => {
    const real = path.join(root, "vol", "ys");
    mkdirSync(real, { recursive: true });
    const home = path.join(root, "home-link");
    symlinkSync(real, home);
    const e = new YsEnv({ ...layout, home });
    writeFileSync(path.join(real, "AGENTS.md"), "g");
    expect((await e.readFile("/AGENTS.md")).toString()).toBe("g");
    await e.mkdirp("/skills/s");
    await e.writeFile("/skills/s/SKILL.md", "s");
    expect(
      readFileSync(path.join(real, "skills", "s", "SKILL.md"), "utf8"),
    ).toBe("s");
  });
});

describe("其余", () => {
  test("命令不执行、家目录是根", async () => {
    await expect(env.exec("ls", "/", { onData: () => {} })).rejects.toThrow();
    expect(await env.homedir()).toBe("/");
    expect(env.kind).toBe("virtual");
    expect(env.id).toBe("ys");
  });

  test("realpath：合成目录与不存在的路径", async () => {
    expect(await env.realpath("/")).toBe("/");
    expect(await env.realpath("/skills")).toBe("/skills");
    expect(await env.realpath("/nope")).toBeNull();
    expect(await env.realpath("/docs/model/../model/a.md")).toBe(
      "/docs/model/a.md",
    );
  });
});

describe("mcp.json 与合成的状态文件", () => {
  const status = () => '{"servers":{}}\n';
  // 校验：内容里有 BAD 就拒绝
  const hooked = (changes: string[] = []) =>
    new YsEnv(
      layout,
      mergeYsHooks({
        files: { "mcp.status.json": status },
        checked: (p) => p === "/mcp.json",
        check: (p, data) =>
          p === "/mcp.json" && data.toString().includes("BAD")
            ? "Invalid mcp.json: BAD"
            : null,
        onChange: (c) => changes.push(`${c.op} ${c.path}`),
      }),
    );

  test("状态文件：可读、可 stat、根里总是列出；写、删、改名都拒绝", async () => {
    const e = hooked();
    expect((await e.readFile("/mcp.status.json")).toString()).toBe(status());
    expect((await e.stat("/mcp.status.json"))?.size).toBe(status().length);
    expect((await e.stat("/mcp.status.json"))?.isFile).toBe(true);
    expect((await e.readdir("/")).map((x) => x.name)).toContain(
      "mcp.status.json",
    );
    expect(await e.realpath("/mcp.status.json")).toBe("/mcp.status.json");
    const chunks: Buffer[] = [];
    for await (const c of await e.readStream("/mcp.status.json", {
      start: 2,
      end: 8,
    }))
      chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe(status().slice(2, 9));
    expect(await code(() => e.writeFile("/mcp.status.json", "x"))).toBe(
      "EACCES",
    );
    expect(await code(() => e.remove("/mcp.status.json"))).toBe("EACCES");
    expect(await code(() => e.rename("/mcp.status.json", "/mcp.json"))).toBe(
      "EACCES",
    );
    // 没接提供者：当不存在
    expect(await env.stat("/mcp.status.json")).toBeNull();
  });

  test("写 /mcp.json：落在 ysHome，过写前校验，成功后通知；不合规不落盘", async () => {
    const changes: string[] = [];
    const e = hooked(changes);
    await e.writeFile("/mcp.json", '{"mcpServers":{}}');
    expect(readFileSync(path.join(layout.home, "mcp.json"), "utf8")).toBe(
      '{"mcpServers":{}}',
    );
    expect(changes).toEqual(["write /mcp.json"]);
    expect(await code(() => e.writeFile("/mcp.json", "BAD"))).toBe("EINVAL");
    expect(readFileSync(path.join(layout.home, "mcp.json"), "utf8")).toBe(
      '{"mcpServers":{}}',
    );
    expect(changes).toHaveLength(1);
    expect((await e.readdir("/")).map((x) => x.name)).toContain("mcp.json");
  });

  test("transfer_files 覆盖 /mcp.json：临时文件加 rename，挪进来之前同样过校验", async () => {
    const changes: string[] = [];
    const e = hooked(changes);
    put(path.join(layout.home, "mcp.json"), "old");
    const tmp = "/.mcp.json.1a2b3c4d.part";
    await e.writeFile(tmp, "BAD");
    expect(await code(() => e.rename(tmp, "/mcp.json"))).toBe("EINVAL");
    expect(readFileSync(path.join(layout.home, "mcp.json"), "utf8")).toBe(
      "old",
    );
    await e.writeFile(tmp, "{}");
    await e.rename(tmp, "/mcp.json");
    expect(readFileSync(path.join(layout.home, "mcp.json"), "utf8")).toBe("{}");
    expect(changes).toContain("rename /.mcp.json.1a2b3c4d.part");
  });

  test("流式写 /mcp.json（transfer_files 不覆盖时直写最终路径）：同样先校验，不合规不落盘", async () => {
    const changes: string[] = [];
    const e = hooked(changes);
    const stream = async (text: string, opts?: { exclusive?: boolean }) => {
      const out = await e.writeStream("/mcp.json", opts);
      await pipeline(Readable.from([Buffer.from(text)]), out);
    };
    const file = path.join(layout.home, "mcp.json");
    expect(await code(() => stream("BAD", { exclusive: true }))).toBe("EINVAL");
    expect(existsSync(file)).toBe(false);
    await stream('{"mcpServers":{}}', { exclusive: true });
    expect(readFileSync(file, "utf8")).toBe('{"mcpServers":{}}');
    expect(changes).toEqual(["write /mcp.json"]);
    // 排他：已经有了就报错，旧内容不动
    expect(await code(() => stream("{}", { exclusive: true }))).toBe("EEXIST");
    expect(readFileSync(file, "utf8")).toBe('{"mcpServers":{}}');
    // 不排他的流式写是覆盖，同样先校验
    expect(await code(() => stream("BAD"))).toBe("EINVAL");
    expect(readFileSync(file, "utf8")).toBe('{"mcpServers":{}}');
  });

  test("要校验的文件太大就拒绝（流式写与 rename 都一样），不放过校验", async () => {
    const e = hooked();
    const big = Buffer.alloc(1024 * 1024 + 1, "a");
    const out = await e.writeStream("/mcp.json");
    expect(await code(() => pipeline(Readable.from([big]), out))).toBe(
      "EINVAL",
    );
    expect(existsSync(path.join(layout.home, "mcp.json"))).toBe(false);
    const tmp = "/.mcp.json.1a2b3c4d.part";
    await e.writeFile(tmp, big);
    expect(await code(() => e.rename(tmp, "/mcp.json"))).toBe("EINVAL");
    // 不要校验的路径照常直写
    const plain = await e.writeStream("/AGENTS.md");
    await pipeline(Readable.from([big]), plain);
    expect(statSync(path.join(layout.home, "AGENTS.md")).size).toBe(big.length);
  });

  test("/mcp.json 本身不许删（要清空就写空的 mcpServers）", async () => {
    put(path.join(layout.home, "mcp.json"), "{}");
    expect(await code(() => hooked().remove("/mcp.json"))).toBe("EACCES");
  });
});

describe("apps：只有登记过的应用看得见，按应用挂载", () => {
  let apps: string[];
  let appEnv: YsEnv;
  beforeEach(() => {
    apps = ["tech", "board"];
    appEnv = new YsEnv(layout, { apps: { names: () => apps } });
    put(path.join(layout.home, "apps", "tech", "APP.md"), "tech md");
    put(path.join(layout.home, "apps", "tech", "public", "index.html"), "<h1>");
    put(path.join(layout.home, "apps", "tech", ".git", "HEAD"), "ref");
    put(path.join(layout.home, "apps", "board", "APP.md"), "board md");
    put(path.join(layout.home, "apps", "stray", "APP.md"), "not registered");
    put(path.join(layout.home, "apps", ".staging-ab12", "APP.md"), "half");
  });

  const appNames = async (p: string) =>
    (await appEnv.readdir(p)).map((e) => e.name);

  test("/apps 只列已登记且目录在的应用；野目录与登记半成品不出现", async () => {
    expect(await appNames("/apps")).toEqual(["board", "tech"]);
    expect(await appNames("/")).toContain("apps");
    expect((await appEnv.stat("/apps"))?.isDirectory).toBe(true);
  });

  test("读：应用里的文件都能读；仓库 .git 不可见、读不到；未登记的应用不存在", async () => {
    expect(await appNames("/apps/tech")).toEqual(["APP.md", "public"]);
    expect((await appEnv.readFile("/apps/tech/APP.md")).toString()).toBe(
      "tech md",
    );
    expect(await appEnv.stat("/apps/tech/.git")).toBeNull();
    expect(await code(() => appEnv.readFile("/apps/tech/.git/HEAD"))).toBe(
      "ENOENT",
    );
    expect(await appEnv.stat("/apps/stray/APP.md")).toBeNull();
    expect(await code(() => appEnv.readdir("/apps/stray"))).toBe("ENOENT");
  });

  test("写：在登记的应用里可写（先授权由权限层判）；新建应用目录、写 /apps 本身、未登记的应用都拒绝", async () => {
    await appEnv.writeFile("/apps/tech/public/new.html", "new");
    expect(
      readFileSync(
        path.join(layout.home, "apps", "tech", "public", "new.html"),
        "utf8",
      ),
    ).toBe("new");
    await appEnv.mkdirp("/apps/tech/data");
    expect(existsSync(path.join(layout.home, "apps", "tech", "data"))).toBe(
      true,
    );
    expect(await code(() => appEnv.mkdirp("/apps/new-app"))).toBe("EACCES");
    expect(await code(() => appEnv.writeFile("/apps/stray/x", "x"))).toBe(
      "EACCES",
    );
    expect(await code(() => appEnv.writeFile("/apps/x", "x"))).toBe("EACCES");
    expect(
      await code(() => appEnv.writeFile("/apps/tech/.git/HEAD", "x")),
    ).toBe("EACCES");
  });

  test("应用目录本身不能删（只有用户在界面里删）；里面的文件可以删；不能把东西改名到别的应用里", async () => {
    expect(await code(() => appEnv.remove("/apps/tech", true))).toBe("EACCES");
    await appEnv.remove("/apps/tech/public/index.html");
    expect(
      existsSync(
        path.join(layout.home, "apps", "tech", "public", "index.html"),
      ),
    ).toBe(false);
    expect(
      await code(() =>
        appEnv.rename("/apps/tech/APP.md", "/apps/board/APP2.md"),
      ),
    ).toBe("EACCES");
    await appEnv.rename("/apps/tech/APP.md", "/apps/tech/APP.old");
    expect(existsSync(path.join(layout.home, "apps", "tech", "APP.old"))).toBe(
      true,
    );
  });

  test("符号链接逃出应用目录（或逃进别的应用）当不存在", async () => {
    symlinkSync(outside, path.join(layout.home, "apps", "tech", "out"));
    symlinkSync(
      path.join(layout.home, "apps", "board"),
      path.join(layout.home, "apps", "tech", "b"),
    );
    expect(await appEnv.stat("/apps/tech/out/secret.txt")).toBeNull();
    expect(await appEnv.stat("/apps/tech/b/APP.md")).toBeNull();
  });

  test("应用里的改动通知出去（路径是虚拟路径），不在应用里的不通知", async () => {
    const seen: string[] = [];
    const watched = new YsEnv(layout, {
      apps: { names: () => apps },
      onChange: (c) => seen.push(`${c.op}:${c.path}`),
    });
    await watched.writeFile("/apps/tech/public/a.html", "a");
    await watched.remove("/apps/tech/public/a.html");
    expect(seen).toEqual([
      "write:/apps/tech/public/a.html",
      "remove:/apps/tech/public/a.html",
    ]);
  });
});

describe("应用的状态文件（合成的只读文件）", () => {
  const namesIn = async (e: YsEnv, p: string) =>
    (await e.readdir(p)).map((x) => x.name);
  const status = (name: string) => `{"name":"${name}"}\n`;
  const hookedEnv = (names: string[]) =>
    new YsEnv(
      layout,
      mergeYsHooks({
        apps: { names: () => names },
        appStatus: (n) => (names.includes(n) ? status(n) : null),
        files: { "mcp.status.json": () => '{"servers":{}}\n' },
      }),
    );

  beforeEach(() => {
    put(path.join(layout.home, "apps", "tech", "APP.md"), "tech md");
  });

  test("可读、能 stat、列在应用目录里，realpath 是它自己；磁盘上没有这个文件", async () => {
    const e = hookedEnv(["tech"]);
    expect((await e.readFile("/apps/tech/.status.json")).toString()).toBe(
      status("tech"),
    );
    const st = await e.stat("/apps/tech/.status.json");
    expect(st?.isFile).toBe(true);
    expect(st?.size).toBe(status("tech").length);
    expect((await e.lstat("/apps/tech/.status.json"))?.isFile).toBe(true);
    expect(await e.realpath("/apps/tech/.status.json")).toBe(
      "/apps/tech/.status.json",
    );
    expect((await namesIn(e, "/apps/tech")).sort()).toEqual([
      ".status.json",
      "APP.md",
    ]);
    // 流式读同样走合成的分支（带 range）
    const chunks: Buffer[] = [];
    for await (const c of await e.readStream("/apps/tech/.status.json", {
      start: 1,
      end: 4,
    }))
      chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe(status("tech").slice(1, 5));
    // 它不是磁盘上的文件：真实目录里没有
    expect(
      existsSync(path.join(layout.home, "apps", "tech", ".status.json")),
    ).toBe(false);
  });

  test("写、删、改名都拒绝，原因说清是现算的", async () => {
    const e = hookedEnv(["tech"]);
    expect(await code(() => e.writeFile("/apps/tech/.status.json", "x"))).toBe(
      "EACCES",
    );
    expect(await code(() => e.remove("/apps/tech/.status.json"))).toBe(
      "EACCES",
    );
    expect(
      await code(() =>
        e.rename("/apps/tech/.status.json", "/apps/tech/.status2.json"),
      ),
    ).toBe("EACCES");
    const why = await e
      .writeFile("/apps/tech/.status.json", "x")
      .catch((err: NodeJS.ErrnoException) => err.message);
    expect(why).toContain("read-only");
    expect(why).toContain("app_restart");
  });

  test("应用不存在：读不到、列不出、stat 为 null；没接钩子也当不存在", async () => {
    const e = hookedEnv(["tech"]);
    expect(await e.stat("/apps/ghost/.status.json")).toBeNull();
    expect(await code(() => e.readFile("/apps/ghost/.status.json"))).toBe(
      "ENOENT",
    );
    expect(await code(() => e.readdir("/apps/ghost"))).toBe("ENOENT");
    expect(await env.stat("/apps/tech/.status.json")).toBeNull();
  });

  test("磁盘上真有同名文件（从草稿带过来的）：读到的仍是合成的，列表里也只出现一次", async () => {
    const e = hookedEnv(["tech"]);
    put(
      path.join(layout.home, "apps", "tech", ".status.json"),
      '{"from":"disk"}\n',
    );
    expect((await e.readFile("/apps/tech/.status.json")).toString()).toBe(
      status("tech"),
    );
    expect((await namesIn(e, "/apps/tech")).sort()).toEqual([
      ".status.json",
      "APP.md",
    ]);
  });

  test("根上的 mcp.status.json 行为不变：仍按名字取，不与被应用的状态文件搞混", async () => {
    const e = hookedEnv(["tech"]);
    expect((await e.readFile("/mcp.status.json")).toString()).toBe(
      '{"servers":{}}\n',
    );
    expect(await namesIn(e, "/")).toContain("mcp.status.json");
  });
});
