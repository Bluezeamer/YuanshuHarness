#!/usr/bin/env node
// 一次性迁移：把「技能内容在数据目录、MCP 配置在库的 config 列、附件区占目录行」的旧部署，
// 搬成 ysHome 里的文件与新的库结构（设计见 docs/model/ys-home.md，步骤见 docs/work/migrate-ys-home.md）。
// 用完可删；不进运行时代码，开发预览不用它（清库重建即可）。
//
// 用法（Server 必须先停；先不带 --yes 看计划）：
//   node scripts/migrate-ys-home.mjs --app <已装的 yuanshu-harness-server 目录> --data <数据目录> \
//     [--ys-home <ysHome>] [--old-ys-home <旧的 ~/.ys>] [--yes]
//
//   --app          能解析出 better-sqlite3 的目录（装好的包目录；缺省当前目录）
//   --data         数据目录，缺省 $YUANSHU_DATA_DIR，再缺省 ~/.yuanshu
//   --ys-home      新的 ysHome，缺省 $YS_HOME，再缺省 ~/.ys
//   --old-ys-home  旧的 ysHome（Docker 旧容器里的 ~/.ys 拷出来的目录）；里面的文件拷进 ysHome，不覆盖已有
//   --yes          真改；改之前先备份库（yuanshu.db.bak-premigrate-<时间>）
//
// 做的事（可重复执行：做过的会被识别出来跳过）：
//   skills      内容 <data>/skills/<名> → <ysHome>/skills/<名>，补文件清单、重算哈希（含可执行位）、
//               git / npm 来源记下原貌哈希；原地登记（observed）的全局改成项目级
//   mcp         mcp_servers.config → <ysHome>/mcp.json（已有的同名条目不覆盖），列改名 conf_hash；
//               第一次启动时这些服务按「配置变了」处理，工具清单与握手结果重新检测
//   directories 删掉附件区的 attachment 目录行及其引用，重建 directories_name 唯一索引
//   schedule    sessions 加 task_id 列与索引，新建 tasks、task_runs、apps 三张表（定时任务与内部应用）
//   im          im_channels、im_chats 两张表与索引（IM 接入）
//   groups      workspace_groups 加 environment_id 列（分组按主机分）：旧分组按里面工作区的主目录所在主机拆开，空分组归 local
//   ys-home     --old-ys-home 里的文件拷进 ysHome
//   agents      删掉旧的全局副本 ~/.agents/skills/yuanshu
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
const opt = (name) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};
const apply = argv.includes("--yes");
const data = path.resolve(
  opt("--data") ??
    process.env.YUANSHU_DATA_DIR ??
    path.join(os.homedir(), ".yuanshu"),
);
const ysHome = path.resolve(
  opt("--ys-home") ?? process.env.YS_HOME ?? path.join(os.homedir(), ".ys"),
);
const oldYsHome = opt("--old-ys-home") && path.resolve(opt("--old-ys-home"));
const app = path.resolve(opt("--app") ?? ".");

const die = (msg) => {
  console.error(`中止：${msg}`);
  process.exit(1);
};
// 计划与结果共用一套输出：不带 --yes 每行标「计划」，带了标「完成」
const say = (text) => console.log(`  [${apply ? "完成" : "计划"}] ${text}`);
const note = (text) => console.log(`  [注意] ${text}`);

// ---- 打开库（与 Server 同样的独占锁：Server 还在跑会立刻失败） ----

const dbFile = path.join(data, "yuanshu.db");
if (!existsSync(dbFile)) die(`${dbFile} 不存在，--data 指对了吗`);
let Database;
try {
  Database = createRequire(path.join(app, "package.json"))("better-sqlite3");
} catch {
  die(
    `在 ${app} 下找不到 better-sqlite3，用 --app 指向装好的 yuanshu-harness-server 目录`,
  );
}
const db = new Database(dbFile, { timeout: 200 });
try {
  db.pragma("locking_mode = EXCLUSIVE");
  db.exec("BEGIN EXCLUSIVE; COMMIT");
} catch {
  die("数据库被占用，先停掉 Server 再迁移");
}
db.pragma("foreign_keys = ON");
if (db.pragma("user_version", { simple: true }) !== 1)
  die("库的结构版本不是 1，这个脚本只认首个部署版本的结构");

const columns = (table) =>
  db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((c) => c.name);

// ---- skills ----

const SKIP = new Set(["node_modules", ".git"]);
const MODE_MASK = 0o777;

// 与 skills/fetch.ts 的 readSkillDir 一致：跳过符号链接、点开头与 node_modules
function readSkillDir(dir) {
  const out = [];
  const walk = (abs, rel) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      const full = path.join(abs, e.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full, r);
      else if (st.isFile())
        out.push({
          path: r,
          content: readFileSync(full),
          mode: st.mode & MODE_MASK,
        });
    }
  };
  walk(dir, "");
  return out;
}

// 与 skills/spec.ts 的 hashFiles 一致：（相对路径，可执行位，内容）集合
function hashFiles(files) {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const x = f.mode & 0o111 ? "x" : "-";
    h.update(
      `${f.path}\0${x}\0${createHash("sha256").update(f.content).digest("hex")}\n`,
    );
  }
  return h.digest("hex");
}

const skillsRoot = path.join(data, "skills");
const skillPlans = [];
const reserved = [];
const oldSkillSchema = !columns("skills").includes("files");
if (oldSkillSchema) {
  for (const row of db.prepare("SELECT * FROM skills ORDER BY name").all()) {
    const origin = row.origin ? JSON.parse(row.origin) : null;
    if (/^yuanshu/.test(row.name)) reserved.push(row.name);
    if (origin?.kind === "observed") {
      skillPlans.push({
        name: row.name,
        observed: true,
        global: row.scope === "global",
      });
      continue;
    }
    const from = path.join(skillsRoot, row.name);
    const to = path.join(ysHome, "skills", row.name);
    const old = existsSync(from) ? readSkillDir(from) : null;
    const here = existsSync(to) ? readSkillDir(to) : null;
    const files = here ?? old;
    if (!files) {
      note(
        `技能 ${row.name} 的内容目录不存在（${from}），保持原样，启动时会标成「缺失」`,
      );
      continue;
    }
    // 目标已有（上次中断后重跑，或别处放进来的）：按目标登记；内容与旧目录一样才删旧目录
    const same = here && old && hashFiles(here) === hashFiles(old);
    if (here && old && !same)
      note(
        `技能 ${row.name} 在 ysHome 里已有不同的内容，按它登记；旧目录 ${from} 留着，自行处理`,
      );
    skillPlans.push({
      name: row.name,
      files,
      hash: hashFiles(files),
      tracked: origin?.kind === "npm" || origin?.kind === "git",
      from,
      to,
      copy: here === null,
      drop: old && (here === null || same),
    });
  }
}
if (reserved.length > 0)
  (apply ? die : note)(
    `技能 ${reserved.join("、")} 的名字以 yuanshu 开头，是内置技能的保留前缀；先在旧版里换个名字重装，再迁移`,
  );

// ---- mcp ----

// 与 mcp/conf.ts 的 toMap / connectionConf、mcp/file.ts 的 fileEntry 一致
const toMap = (entries) =>
  Object.fromEntries(
    entries.map((e) => [
      e.key,
      e.secretId === undefined
        ? (e.value ?? "")
        : `${e.prefix ?? ""}\${secret:${e.secretId}}`,
    ]),
  );
const fileEntry = (c) =>
  c.transport === "http"
    ? {
        type: "http",
        url: c.url,
        ...(c.headers?.length ? { headers: toMap(c.headers) } : {}),
      }
    : {
        command: c.command,
        ...(c.args?.length ? { args: c.args } : {}),
        ...(c.env?.length ? { env: toMap(c.env) } : {}),
        ...(c.cwd ? { cwd: c.cwd } : {}),
      };

const mcpFile = path.join(ysHome, "mcp.json");
const oldMcpSchema = columns("mcp_servers").includes("config");
let mcpDoc = { mcpServers: {} };
const mcpAdds = [];
if (oldMcpSchema) {
  if (existsSync(mcpFile)) {
    try {
      mcpDoc = JSON.parse(readFileSync(mcpFile, "utf8"));
    } catch (e) {
      die(`${mcpFile} 读不了（${e.message}），先处理它`);
    }
    const isObj = (v) =>
      typeof v === "object" && v !== null && !Array.isArray(v);
    if (
      !isObj(mcpDoc) ||
      (mcpDoc.mcpServers !== undefined && !isObj(mcpDoc.mcpServers))
    )
      die(`${mcpFile} 的顶层不是 {"mcpServers": {…}}，先处理它`);
    mcpDoc.mcpServers ??= {};
  }
  for (const row of db
    .prepare("SELECT name, config FROM mcp_servers ORDER BY name")
    .all()) {
    if (row.name in mcpDoc.mcpServers) {
      note(`mcp.json 里已有 ${row.name}，保留文件里的`);
      continue;
    }
    mcpAdds.push({ name: row.name, entry: fileEntry(JSON.parse(row.config)) });
  }
}

// ---- directories ----

const oldIndex = db
  .prepare("SELECT sql FROM sqlite_master WHERE name = 'directories_name'")
  .get()
  ?.sql?.includes("WHERE");
const attachmentDirs = db
  .prepare("SELECT id FROM directories WHERE environment_id = 'attachment'")
  .all()
  .map((r) => r.id);

// ---- schedule / apps ----

// 定时任务与内部应用落地后新增的列与表；DDL 与 store/baseline.ts 一致（测试里比对新版的全新库，防漂移）。
// 整段在一个事务里做，所以只看 sessions.task_id 在不在。
const oldScheduleSchema = !columns("sessions").includes("task_id");
const SCHEDULE_DDL = `
  ALTER TABLE sessions ADD COLUMN task_id TEXT;
  CREATE INDEX sessions_task ON sessions(task_id);

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    schedule TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    paused_reason TEXT,
    app TEXT,
    spec TEXT NOT NULL,
    notify TEXT NOT NULL DEFAULT 'failure',
    catch_up TEXT NOT NULL DEFAULT 'none',
    next_at TEXT,
    last_run_at TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    origin TEXT NOT NULL,
    workspace_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX tasks_name ON tasks(lower(name));

  CREATE TABLE task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL,
    due_at TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    status TEXT NOT NULL,
    session_id TEXT,
    exit_code INTEGER,
    log_path TEXT,
    summary TEXT NOT NULL DEFAULT '',
    denials TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX task_runs_task ON task_runs(task_id, started_at);

  CREATE TABLE apps (
    name TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    local_port INTEGER NOT NULL UNIQUE,
    enabled INTEGER NOT NULL DEFAULT 1,
    origin TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`;

// ---- im ----

// IM 接入（docs/model/im.md §2）的渠道与聊天两张表；DDL 与 store/baseline.ts 一致（测试里比对新版的全新库，防漂移）。
// 没有加列的依附物，所以只看 im_channels 在不在。
const oldImSchema = !db
  .prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'im_channels'",
  )
  .get();
const IM_DDL = `
  CREATE TABLE im_channels (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    credentials BLOB NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE im_chats (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES im_channels(id) ON DELETE CASCADE,
    peer_id TEXT NOT NULL,
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    session_id TEXT,
    last_inbound_at TEXT,
    proactive TEXT NOT NULL DEFAULT 'ok',
    created_at TEXT NOT NULL,
    UNIQUE (channel_id, peer_id)
  );

  CREATE INDEX im_chats_workspace ON im_chats(workspace_id);
`;

// ---- groups ----

// 分组按主机分：旧分组是全局的，里面的工作区可能在好几台主机上。每台主机留一个同名同色的分组，
// 第一台沿用原行，其余新建；没有工作区的空分组归 local（列的默认值）。
const oldGroupSchema = !columns("workspace_groups").includes("environment_id");
const groupSplits = [];
if (oldGroupSchema) {
  const rows = db
    .prepare(
      `SELECT w.id AS wid, w.group_id AS gid, d.environment_id AS env
       FROM workspaces w
       JOIN workspace_directories wd ON wd.workspace_id = w.id
         AND wd.position = (SELECT MIN(position) FROM workspace_directories WHERE workspace_id = w.id)
       JOIN directories d ON d.id = wd.directory_id
       WHERE w.group_id IS NOT NULL ORDER BY w.group_id, d.environment_id`,
    )
    .all();
  for (const g of db.prepare("SELECT * FROM workspace_groups").all()) {
    const envs = new Map();
    for (const r of rows)
      if (r.gid === g.id) envs.set(r.env, [...(envs.get(r.env) ?? []), r.wid]);
    groupSplits.push({ group: g, envs: [...envs] });
  }
}

// ---- 文件：旧 ysHome、旧的全局副本 ----

const countFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).reduce(
    (n, e) => n + (e.isDirectory() ? countFiles(path.join(dir, e.name)) : 1),
    0,
  );
const copyOld =
  oldYsHome && oldYsHome !== ysHome && existsSync(oldYsHome) ? oldYsHome : null;
const globalCopies = path.join(os.homedir(), ".agents", "skills", "yuanshu");

// ---- 执行 ----

console.log(
  `${apply ? "迁移" : "计划（没有改任何东西，确认后加 --yes）"}：数据目录 ${data}，ysHome ${ysHome}`,
);

const nothing =
  skillPlans.length === 0 &&
  mcpAdds.length === 0 &&
  !oldSkillSchema &&
  !oldMcpSchema &&
  !oldIndex &&
  !oldScheduleSchema &&
  !oldImSchema &&
  !oldGroupSchema &&
  attachmentDirs.length === 0 &&
  !copyOld &&
  !existsSync(globalCopies);
if (nothing) {
  console.log("没有要迁移的东西（已经迁过，或本来就是新结构）");
  process.exit(0);
}

let backup = null;
if (apply) {
  backup = `${dbFile}.bak-premigrate-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  copyFileSync(dbFile, backup);
}

console.log("skills");
for (const p of skillPlans) {
  if (p.observed) {
    say(
      `${p.name}：原地登记的技能${p.global ? "，全局改成项目级（要用的工作区重新分配）" : "，不用改"}`,
    );
    continue;
  }
  say(
    `${p.name}：${p.files.length} 个文件${p.copy ? `，内容从 ${p.from} 搬到 ${p.to}` : "，内容已在 ysHome"}，补清单与哈希`,
  );
  if (!apply || !p.copy) continue;
  // 先写到临时目录再改名：中断后重跑，目标目录要么没有、要么是完整的
  const tmp = `${p.to}.migrating`;
  rmSync(tmp, { recursive: true, force: true });
  for (const f of p.files) {
    const target = path.join(tmp, ...f.path.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, f.content);
    chmodSync(target, f.mode);
  }
  renameSync(tmp, p.to);
}

console.log("mcp");
for (const a of mcpAdds) say(`${a.name} 写进 mcp.json`);
if (oldMcpSchema)
  say("mcp_servers.config 列改名 conf_hash（第一次启动时重新检测）");
if (apply && mcpAdds.length > 0) {
  for (const a of mcpAdds) mcpDoc.mcpServers[a.name] = a.entry;
  mkdirSync(ysHome, { recursive: true });
  const tmp = `${mcpFile}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(mcpDoc, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, mcpFile);
}

console.log("directories");
if (attachmentDirs.length > 0)
  say(`删除 ${attachmentDirs.length} 个附件区目录行及其引用（附件文件不动）`);
if (oldIndex) say("重建 directories_name 唯一索引（不再排除附件行）");

console.log("schedule");
if (oldScheduleSchema)
  say("sessions 加 task_id 列与索引，新建 tasks、task_runs、apps 三张表");

console.log("im");
if (oldImSchema) say("新建 im_channels、im_chats 两张表与索引");

console.log("groups");
if (oldGroupSchema)
  say("workspace_groups 加 environment_id 列（分组按主机分）");
for (const { group, envs } of groupSplits)
  say(
    envs.length === 0
      ? `分组「${group.name}」：没有工作区，归 local`
      : `分组「${group.name}」：${envs.map(([env, ids]) => `${env} ${ids.length} 个`).join("、")}${envs.length > 1 ? "，按主机拆成多个分组" : ""}`,
  );

if (apply) {
  db.transaction(() => {
    if (oldSkillSchema) {
      db.exec(`ALTER TABLE skills ADD COLUMN files TEXT NOT NULL DEFAULT '[]';
               ALTER TABLE skills ADD COLUMN pristine_hash TEXT;
               ALTER TABLE skills ADD COLUMN scripts TEXT NOT NULL DEFAULT 'allow'`);
      const fill = db.prepare(
        "UPDATE skills SET hash = ?, files = ?, pristine_hash = ? WHERE name = ?",
      );
      for (const p of skillPlans) {
        if (p.observed) {
          db.prepare("UPDATE skills SET scope = 'project' WHERE name = ?").run(
            p.name,
          );
          continue;
        }
        const entries = p.files.map((f) => ({ path: f.path, mode: f.mode }));
        fill.run(
          p.hash,
          JSON.stringify(entries),
          p.tracked ? p.hash : null,
          p.name,
        );
      }
    }
    if (oldMcpSchema) {
      db.exec("ALTER TABLE mcp_servers RENAME COLUMN config TO conf_hash");
      db.exec("UPDATE mcp_servers SET conf_hash = 'migrated'");
    }
    if (attachmentDirs.length > 0) {
      for (const table of ["workspace_directories", "variable_refs"])
        db.prepare(
          `DELETE FROM ${table} WHERE directory_id IN (SELECT id FROM directories WHERE environment_id = 'attachment')`,
        ).run();
      db.prepare(
        "DELETE FROM directories WHERE environment_id = 'attachment'",
      ).run();
    }
    if (oldIndex) {
      db.exec(`DROP INDEX directories_name;
               CREATE UNIQUE INDEX directories_name ON directories(environment_id, name)`);
    }
    if (oldScheduleSchema) db.exec(SCHEDULE_DDL);
    if (oldImSchema) db.exec(IM_DDL);
    if (oldGroupSchema) {
      db.exec(
        "ALTER TABLE workspace_groups ADD COLUMN environment_id TEXT NOT NULL DEFAULT 'local'",
      );
      const setEnv = db.prepare(
        "UPDATE workspace_groups SET environment_id = ? WHERE id = ?",
      );
      const addGroup = db.prepare(
        "INSERT INTO workspace_groups (id, name, environment_id, tone, collapsed, sort_order) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const move = db.prepare(
        "UPDATE workspaces SET group_id = ? WHERE id = ?",
      );
      for (const { group: g, envs } of groupSplits)
        for (const [i, [env, ids]] of envs.entries()) {
          if (i === 0) {
            setEnv.run(env, g.id);
            continue;
          }
          const id = randomUUID();
          addGroup.run(id, g.name, env, g.tone, g.collapsed, g.sort_order);
          for (const wid of ids) move.run(id, wid);
        }
    }
  })();
}

console.log("文件");
if (copyOld) {
  say(
    `${oldYsHome} 里的 ${countFiles(oldYsHome)} 个文件拷进 ${ysHome}（不覆盖已有）`,
  );
  if (apply)
    cpSync(oldYsHome, ysHome, {
      recursive: true,
      force: false,
      errorOnExist: false,
    });
}
if (existsSync(globalCopies)) {
  say(
    `删除旧的全局副本 ${globalCopies}（${readdirSync(globalCopies).length} 项）`,
  );
  if (apply) rmSync(globalCopies, { recursive: true, force: true });
}
// 内容都拷到 ysHome 了，旧目录才删
if (apply)
  for (const p of skillPlans)
    if (p.drop) rmSync(p.from, { recursive: true, force: true });

db.close();
console.log(
  apply
    ? `完成。备份在 ${backup}；现在可以启动新版 Server。`
    : "以上只是计划。确认后加 --yes 执行。",
);
