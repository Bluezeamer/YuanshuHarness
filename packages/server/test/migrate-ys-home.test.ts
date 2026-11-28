// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 测试里要写 ${secret:id} 这类字面量
// scripts/migrate-ys-home.mjs 的验收：造一份首个部署版本形状的数据，跑脚本，再用新版代码打开，
// 技能的哈希与清单、MCP 配置的往返都要和新版自己算出来的一致（脚本里重复了几段算法，靠这里防漂移）。
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { connectionConf } from "../src/mcp/conf.js";
import { McpFile } from "../src/mcp/file.js";
import type { SkillFile } from "../src/skills/spec.js";
import { type Db, openDatabase } from "../src/store/db.js";
import { McpStore } from "../src/store/mcp.js";
import { SkillStore } from "../src/store/skills.js";
import { WorkspaceGroupStore } from "../src/store/workspace-groups.js";
import { WorkspaceStore } from "../src/store/workspaces.js";
import { makeTmpDir } from "./support/tmp-registry.js";

const SCRIPT = fileURLToPath(
  new URL("../../../scripts/migrate-ys-home.mjs", import.meta.url),
);
const APP = fileURLToPath(new URL("..", import.meta.url));
const NOW = "2026-11-01T00:00:00.000Z";

const md = (name: string) =>
  `---\nname: ${name}\ndescription: ${name} 的说明\n---\n\n# ${name}\n`;

const GIT_FILES: SkillFile[] = [
  { path: "SKILL.md", content: Buffer.from(md("git-skill")), mode: 0o644 },
  { path: "scripts/run.sh", content: Buffer.from("echo hi\n"), mode: 0o755 },
];
const LOCAL_FILES: SkillFile[] = [
  { path: "SKILL.md", content: Buffer.from(md("local-skill")), mode: 0o644 },
];
const GIT_ORIGIN = { kind: "git", url: "https://git.invalid/r.git" };

const STDIO = {
  transport: "stdio",
  command: "npx",
  args: ["-y", "srv"],
  env: [
    { key: "A", value: "1" },
    { key: "TOK", secretId: "sec1", prefix: "Bearer " },
  ],
  cwd: "/w",
};
const HTTP = {
  transport: "http",
  url: "https://mcp.invalid/mcp",
  headers: [{ key: "Authorization", secretId: "sec2", prefix: "Bearer " }],
};
const PLAIN = { transport: "stdio", command: "uvx", args: ["x"], env: [] };

/** 首个部署版本形状的数据目录：新版建库，再把几处结构退回去。 */
function oldDeployment() {
  const base = makeTmpDir("yuanshu-migrate-");
  const data = path.join(base, "data");
  const home = path.join(base, "home");
  const ysHome = path.join(base, "ys");
  mkdirSync(data);
  mkdirSync(home);
  const db = openDatabase(data);
  db.exec(`
    ALTER TABLE mcp_servers RENAME COLUMN conf_hash TO config;
    ALTER TABLE skills DROP COLUMN files;
    ALTER TABLE skills DROP COLUMN pristine_hash;
    ALTER TABLE skills DROP COLUMN scripts;
    DROP INDEX directories_name;
    CREATE UNIQUE INDEX directories_name ON directories(environment_id, name)
      WHERE environment_id != 'attachment';
    DROP INDEX sessions_task;
    ALTER TABLE sessions DROP COLUMN task_id;
    DROP TABLE task_runs;
    DROP TABLE tasks;
    DROP TABLE apps;
    DROP TABLE im_chats;
    DROP TABLE im_channels;
    ALTER TABLE workspace_groups DROP COLUMN environment_id;
  `);
  const addSkill = (
    name: string,
    scope: string,
    origin: object | null,
    files: SkillFile[],
  ) => {
    for (const f of files) {
      const target = path.join(data, "skills", name, ...f.path.split("/"));
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, f.content);
      chmodSync(target, f.mode ?? 0o644);
    }
    db.prepare(
      `INSERT INTO skills (name, description, scope, source, hash, created_at, updated_at, origin)
       VALUES (?, ?, ?, 'x', 'old-hash', ?, ?, ?)`,
    ).run(
      name,
      `${name} 的说明`,
      scope,
      NOW,
      NOW,
      origin && JSON.stringify(origin),
    );
  };
  addSkill("git-skill", "global", GIT_ORIGIN, GIT_FILES);
  addSkill("local-skill", "project", { kind: "dir", path: "/x" }, LOCAL_FILES);
  addSkill(
    "obs-skill",
    "global",
    { kind: "observed", path: "/h/skills/obs-skill", hostId: "local" },
    [],
  );
  // 库里有记录、内容目录没了
  addSkill("lost-skill", "global", null, []);
  for (const [name, config] of [
    ["fx", STDIO],
    ["web", HTTP],
    ["plain", PLAIN],
  ] as const)
    db.prepare(
      "INSERT INTO mcp_servers (name, config, created_at, updated_at) VALUES (?, ?, ?, ?)",
    ).run(name, JSON.stringify(config), NOW, NOW);
  db.prepare(
    "UPDATE mcp_servers SET exposure = 'hidden', timeout = 9, is_global = 1, tools = '[]' WHERE name = 'fx'",
  ).run();
  // 一个普通目录与一个附件区目录，都挂在同一个工作区下
  const ws = new WorkspaceStore(db).create({ name: "w" }).id;
  for (const [id, name, env, pos] of [
    ["d-proj", "proj", "local", 0],
    ["d-att", "attachment", "attachment", 1],
  ] as const) {
    db.prepare(
      "INSERT INTO directories (id, name, path, environment_id, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, name, `/p/${id}`, env, NOW);
    db.prepare(
      "INSERT INTO workspace_directories (workspace_id, position, directory_id) VALUES (?, ?, ?)",
    ).run(ws, pos, id);
  }
  db.prepare(
    `INSERT INTO variable_refs (name, directory_id, host_id, tool_call_id, at, result)
     VALUES ('V', 'd-att', 'local', 't1', ?, 'x')`,
  ).run(NOW);
  db.close();
  // 旧的全局副本
  const copies = path.join(home, ".agents", "skills", "yuanshu", "git-skill");
  mkdirSync(copies, { recursive: true });
  writeFileSync(path.join(copies, "SKILL.md"), md("git-skill"));
  return { base, data, home, ysHome };
}

type Dep = ReturnType<typeof oldDeployment>;

const run = (d: Dep, ...extra: string[]) =>
  execFileSync(
    process.execPath,
    [SCRIPT, "--app", APP, "--data", d.data, "--ys-home", d.ysHome, ...extra],
    { env: { ...process.env, HOME: d.home }, encoding: "utf8", stdio: "pipe" },
  );

const dbFile = (d: Dep) => path.join(d.data, "yuanshu.db");

describe("migrate-ys-home", () => {
  test("不带 --yes 只列计划：库、技能目录、全局副本都原样", () => {
    const d = oldDeployment();
    const before = readFileSync(dbFile(d));
    const old = path.join(d.base, "old-ys");
    mkdirSync(old);
    writeFileSync(path.join(old, "AGENTS.md"), "old");
    const out = run(d, "--old-ys-home", old);
    expect(out).toContain("计划");
    expect(out).toContain("git-skill");
    expect(readFileSync(dbFile(d)).equals(before)).toBe(true);
    expect(existsSync(path.join(d.data, "skills", "git-skill"))).toBe(true);
    expect(existsSync(d.ysHome)).toBe(false);
    expect(existsSync(path.join(d.home, ".agents/skills/yuanshu"))).toBe(true);
  });

  test("--yes：技能、MCP、目录行、旧副本都迁好，新版代码打开后与自己算的一致", () => {
    const d = oldDeployment();
    // ysHome 里已有的 mcp.json 条目不被覆盖，别的顶层键保留
    mkdirSync(d.ysHome);
    writeFileSync(
      path.join(d.ysHome, "mcp.json"),
      JSON.stringify({
        mcpServers: { plain: { command: "keep-me" } },
        note: "kept",
      }),
    );
    const out = run(d, "--yes");
    expect(out).toContain("完成");
    expect(
      readdirSync(d.data).some((f) =>
        f.startsWith("yuanshu.db.bak-premigrate-"),
      ),
    ).toBe(true);

    const db = openDatabase(d.data);
    try {
      // ---- 技能：与新版 SkillStore 自己登记同样内容的结果一致 ----
      const ref = refRecord("git-skill", GIT_FILES, GIT_ORIGIN);
      const store = new SkillStore(db, path.join(d.ysHome, "skills"));
      const git = store.get("git-skill");
      expect(git?.hash).toBe(ref.hash);
      expect(git?.pristineHash).toBe(ref.hash);
      expect(sorted(git?.files)).toEqual(sorted(ref.files));
      expect(git?.scope).toBe("global");
      // 对账不该发现任何变化
      const again = store.reconcileAll(true);
      expect(again.find((r) => r.name === "git-skill")?.hash).toBe(ref.hash);
      expect(
        statSync(path.join(d.ysHome, "skills/git-skill/scripts/run.sh")).mode &
          0o111,
      ).not.toBe(0);
      expect(existsSync(path.join(d.data, "skills", "git-skill"))).toBe(false);

      const local = store.get("local-skill");
      expect(local?.hash).toBe(
        refRecord("local-skill", LOCAL_FILES, null).hash,
      );
      expect(local?.pristineHash).toBeNull();
      // 原地登记的全局技能改成项目级；内容目录没了的保持原样
      expect(store.get("obs-skill")).toMatchObject({
        scope: "project",
        files: [],
      });
      expect(store.get("lost-skill")).toMatchObject({
        scope: "global",
        files: [],
      });

      // ---- MCP：新版从 mcp.json 读回来的配置与旧列里的一致，选项保留，缓存作废 ----
      expect(
        db.prepare("SELECT DISTINCT conf_hash FROM mcp_servers").all(),
      ).toEqual([{ conf_hash: "migrated" }]);
      const mcp = new McpStore(
        db,
        new McpFile(path.join(d.ysHome, "mcp.json")),
      );
      const sync = mcp.sync();
      expect(sync.changed.sort()).toEqual(["fx", "plain", "web"]);
      expect(sync.removed).toEqual([]);
      expect(connectionConf(mcp.get("fx")?.config as never)).toEqual(
        connectionConf(STDIO as never),
      );
      expect(connectionConf(mcp.get("web")?.config as never)).toEqual(
        connectionConf(HTTP as never),
      );
      expect(mcp.get("fx")).toMatchObject({
        exposure: "hidden",
        timeout: 9,
        global: true,
        tools: null,
      });
      const file = JSON.parse(
        readFileSync(path.join(d.ysHome, "mcp.json"), "utf8"),
      );
      expect(file.note).toBe("kept");
      expect(file.mcpServers.plain).toEqual({ command: "keep-me" });
      expect(file.mcpServers.web.type).toBe("http");
      expect(file.mcpServers.fx.env.TOK).toBe("Bearer ${secret:sec1}");
      expect(statSync(path.join(d.ysHome, "mcp.json")).mode & 0o777).toBe(
        0o600,
      );

      // ---- 目录行：附件区的行与引用都没了，唯一索引不再排除附件行 ----
      expect(
        db.prepare("SELECT id FROM directories ORDER BY id").all(),
      ).toEqual([{ id: "d-proj" }]);
      expect(
        db.prepare("SELECT directory_id FROM workspace_directories").all(),
      ).toEqual([{ directory_id: "d-proj" }]);
      expect(db.prepare("SELECT id FROM variable_refs").all()).toEqual([]);
      expect(indexSql(db)).not.toContain("WHERE");

      // ---- 表结构：迁完与新版的全新库一模一样（脚本里的 DDL 抄自 baseline，靠这里防漂移） ----
      const fresh = openDatabase(makeTmpDir("yuanshu-migrate-fresh-"));
      try {
        expect(schemaOf(db)).toEqual(schemaOf(fresh));
      } finally {
        fresh.close();
      }
    } finally {
      db.close();
    }
    expect(existsSync(path.join(d.home, ".agents/skills/yuanshu"))).toBe(false);

    // 做过的再跑一遍：什么也不用做
    expect(run(d)).toContain("没有要迁移的东西");
  });

  test("只缺定时任务、应用与 IM 的表（前几项已迁过）：照样补上，已有的行不动", () => {
    const d = oldDeployment();
    run(d, "--yes");
    const db = openDatabase(d.data);
    db.prepare(
      `INSERT INTO sessions (id, name, created_at, updated_at) VALUES ('s1', 't', ?, ?)`,
    ).run(NOW, NOW);
    db.exec(`
      DROP INDEX sessions_task;
      ALTER TABLE sessions DROP COLUMN task_id;
      DROP TABLE task_runs;
      DROP TABLE tasks;
      DROP TABLE apps;
      DROP TABLE im_chats;
      DROP TABLE im_channels;
    `);
    db.close();
    const out = run(d, "--yes");
    expect(out).toContain("三张表");
    expect(out).toContain("im_channels");
    const after = openDatabase(d.data);
    try {
      expect(after.prepare("SELECT id, task_id FROM sessions").all()).toEqual([
        { id: "s1", task_id: null },
      ]);
      expect(after.prepare("SELECT count(*) AS n FROM tasks").get()).toEqual({
        n: 0,
      });
      expect(
        after.prepare("SELECT count(*) AS n FROM im_channels").get(),
      ).toEqual({ n: 0 });
      expect(after.prepare("SELECT count(*) AS n FROM im_chats").get()).toEqual(
        { n: 0 },
      );
    } finally {
      after.close();
    }
  });

  test("分组按主机拆：跨主机的旧分组每台主机一个同名同色的分组，单主机的原地改列，空分组归 local", () => {
    const d = oldDeployment();
    const db = openDatabase(d.data);
    const store = new WorkspaceStore(db);
    // 主目录在 env 上的工作区
    const mount = (env: string, name: string) => {
      const id = store.create({ name }).id;
      db.prepare(
        "INSERT INTO directories (id, name, path, environment_id, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(`d-${name}`, name, `/p/${name}`, env, NOW);
      db.prepare(
        "INSERT INTO workspace_directories (workspace_id, position, directory_id) VALUES (?, 0, ?)",
      ).run(id, `d-${name}`);
      return id;
    };
    const group = (id: string, name: string, members: string[]) => {
      db.prepare(
        "INSERT INTO workspace_groups (id, name, tone, collapsed, sort_order) VALUES (?, ?, 3, 1, 7)",
      ).run(id, name);
      for (const m of members)
        db.prepare("UPDATE workspaces SET group_id = ? WHERE id = ?").run(
          id,
          m,
        );
    };
    const a = mount("local", "a");
    const b = mount("dev1", "b");
    const c = mount("dev1", "c");
    const e = mount("dev2", "e");
    group("g-mixed", "混合", [a, b, c]);
    group("g-solo", "单机", [e]);
    group("g-empty", "空", []);
    db.close();

    const plan = run(d);
    expect(plan).toContain("按主机拆成多个分组");
    expect(plan).toContain("没有工作区，归 local");

    run(d, "--yes");
    const after = openDatabase(d.data);
    try {
      const groups = new WorkspaceGroupStore(after).list();
      const workspaces = new WorkspaceStore(after);
      const by = (name: string) =>
        groups
          .filter((g) => g.name === name)
          .map((g) => [g.environmentId, g.id] as const)
          .sort();
      const groupOf = (id: string) =>
        groups.find((g) => g.id === workspaces.get(id)?.groupId)?.environmentId;
      // 跨主机：每台主机一个，色号、折叠、排序沿用，原行留给第一台主机
      expect(by("混合").map(([env]) => env)).toEqual(["dev1", "local"]);
      expect(by("混合")[0]?.[1]).toBe("g-mixed");
      for (const g of groups.filter((x) => x.name === "混合"))
        expect(g).toMatchObject({ tone: 3, collapsed: true, order: 7 });
      expect([a, b, c].map(groupOf)).toEqual(["local", "dev1", "dev1"]);
      // 单主机：原行改列，工作区不动；空分组归 local
      expect(by("单机")).toEqual([["dev2", "g-solo"]]);
      expect(workspaces.get(e)?.groupId).toBe("g-solo");
      expect(by("空")).toEqual([["local", "g-empty"]]);
    } finally {
      after.close();
    }
  });

  test("ysHome 里已有同名技能目录：按它登记，旧目录留着并提示", () => {
    const d = oldDeployment();
    const there = path.join(d.ysHome, "skills", "local-skill");
    mkdirSync(there, { recursive: true });
    const files = [
      {
        path: "SKILL.md",
        content: Buffer.from(md("local-skill").replace("说明", "新说明")),
        mode: 0o644,
      },
    ];
    writeFileSync(path.join(there, "SKILL.md"), files[0]?.content as Buffer);
    const out = run(d, "--yes");
    expect(out).toContain("旧目录");
    expect(existsSync(path.join(d.data, "skills", "local-skill"))).toBe(true);
    const db = openDatabase(d.data);
    try {
      expect(
        new SkillStore(db, path.join(d.ysHome, "skills")).get("local-skill")
          ?.hash,
      ).toBe(refRecord("local-skill", files, null).hash);
    } finally {
      db.close();
    }
  });

  test("中断后重跑：目标目录里只有完整的内容；内容一样才删旧目录", () => {
    const d = oldDeployment();
    // 上次拷了一半被打断：留下的是临时目录，不是半个正式目录
    const half = path.join(d.ysHome, "skills", "git-skill.migrating");
    mkdirSync(half, { recursive: true });
    writeFileSync(path.join(half, "SKILL.md"), "half");
    // 已经拷完、库还没改的技能：内容与旧目录一样
    const done = path.join(d.ysHome, "skills", "local-skill");
    mkdirSync(done, { recursive: true });
    writeFileSync(
      path.join(done, "SKILL.md"),
      LOCAL_FILES[0]?.content as Buffer,
    );
    const out = run(d, "--yes");
    expect(out).not.toContain("留着");
    expect(existsSync(half)).toBe(false);
    expect(existsSync(path.join(d.data, "skills", "local-skill"))).toBe(false);
    expect(
      readFileSync(path.join(d.ysHome, "skills/git-skill/SKILL.md"), "utf8"),
    ).toContain("git-skill");
  });

  test("名字以 yuanshu 开头的技能：计划里点名，--yes 时中止、不改任何东西", () => {
    const d = oldDeployment();
    const db = openDatabase(d.data);
    db.prepare(
      "UPDATE skills SET name = 'yuanshu-mine' WHERE name = 'local-skill'",
    ).run();
    db.close();
    expect(run(d)).toContain("yuanshu-mine");
    expect(() => run(d, "--yes")).toThrow(/保留前缀/);
    expect(existsSync(d.ysHome)).toBe(false);
  });

  test("已有的 mcp.json 顶层不对：中止，不改任何东西", () => {
    const d = oldDeployment();
    mkdirSync(d.ysHome);
    for (const text of ["[]", '{"mcpServers":[]}']) {
      writeFileSync(path.join(d.ysHome, "mcp.json"), text);
      expect(() => run(d, "--yes")).toThrow(/顶层/);
      expect(readFileSync(path.join(d.ysHome, "mcp.json"), "utf8")).toBe(text);
    }
    expect(existsSync(path.join(d.data, "skills", "git-skill"))).toBe(true);
  });

  test("--old-ys-home 里的文件拷进 ysHome，不覆盖已有", () => {
    const d = oldDeployment();
    const old = path.join(d.base, "old-ys");
    mkdirSync(path.join(old, "workflows"), { recursive: true });
    writeFileSync(path.join(old, "AGENTS.md"), "old agents");
    writeFileSync(path.join(old, "settings.json"), "old settings");
    writeFileSync(path.join(old, "workflows", "w.json"), "{}");
    mkdirSync(d.ysHome);
    writeFileSync(path.join(d.ysHome, "settings.json"), "new settings");
    run(d, "--yes", "--old-ys-home", old);
    expect(readFileSync(path.join(d.ysHome, "AGENTS.md"), "utf8")).toBe(
      "old agents",
    );
    expect(readFileSync(path.join(d.ysHome, "workflows/w.json"), "utf8")).toBe(
      "{}",
    );
    expect(readFileSync(path.join(d.ysHome, "settings.json"), "utf8")).toBe(
      "new settings",
    );
  });

  test("Server 还占着库时中止，不改任何东西", () => {
    const d = oldDeployment();
    const held = openDatabase(d.data);
    try {
      expect(() => run(d, "--yes")).toThrow(/占用/);
    } finally {
      held.close();
    }
    expect(existsSync(d.ysHome)).toBe(false);
    expect(existsSync(path.join(d.data, "skills", "git-skill"))).toBe(true);
  });
});

// ---- 小件 ----

const sorted = <T extends { path: string }>(entries: T[] | undefined): T[] =>
  [...(entries ?? [])].sort((a, b) => (a.path < b.path ? -1 : 1));

const indexSql = (db: Db): string =>
  (
    db
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'directories_name'")
      .get() as { sql: string }
  ).sql;

/** 表（列的名字、类型、非空、默认值，按名字排）与索引（建索引语句）的全貌，不看列的先后。 */
function schemaOf(db: Db) {
  const names = (type: string) =>
    (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all(type) as { name: string }[]
    ).map((r) => r.name);
  return {
    tables: Object.fromEntries(
      names("table").map((t) => [
        t,
        (
          db.prepare(`PRAGMA table_info(${t})`).all() as {
            name: string;
            type: string;
            notnull: number;
            dflt_value: string | null;
          }[]
        )
          .map(({ name, type, notnull, dflt_value }) => ({
            name,
            type,
            notnull,
            dflt_value,
          }))
          .sort((a, b) => (a.name < b.name ? -1 : 1)),
      ]),
    ),
    indexes: Object.fromEntries(
      names("index").map((i) => [
        i,
        (
          db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(i) as {
            sql: string;
          }
        ).sql.replace(/\s+/g, " "),
      ]),
    ),
  };
}

/** 新版 SkillStore 自己登记同样内容得到的哈希与清单。 */
function refRecord(name: string, files: SkillFile[], origin: object | null) {
  const db = openDatabase(makeTmpDir("yuanshu-migrate-ref-"));
  try {
    const store = new SkillStore(db, makeTmpDir("yuanshu-migrate-refs-"));
    const r = store.create(name, "global", "x", files, {
      origin: origin as never,
    });
    if (!r.ok) throw new Error(r.error);
    return { hash: r.value.hash, files: r.value.files };
  } finally {
    db.close();
  }
}
