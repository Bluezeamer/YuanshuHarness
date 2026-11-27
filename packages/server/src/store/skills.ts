import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isBuiltinSkill } from "../env/ys-map.js";
import { readSkillDir } from "../skills/fetch.js";
import { isTracked, parseOrigin, type SkillSource } from "../skills/source.js";
import {
  checkSkillMd,
  hashFiles,
  SKILL_FILE,
  type SkillFile,
  safeRelPath,
  sizeProblem,
} from "../skills/spec.js";
import type { Db } from "./db.js";

export const SCOPES = ["global", "project"] as const;
export type SkillScope = (typeof SCOPES)[number];
export const isScope = (v: unknown): v is SkillScope =>
  typeof v === "string" && (SCOPES as readonly string[]).includes(v);

/** 技能脚本档位（permission-rules.md §7）：allow = 清单内且哈希一致的脚本缺省放行，ask = 回到命令规则。 */
export const SCRIPT_POLICIES = ["allow", "ask"] as const;
export type ScriptPolicy = (typeof SCRIPT_POLICIES)[number];
export const isScriptPolicy = (v: unknown): v is ScriptPolicy =>
  typeof v === "string" && (SCRIPT_POLICIES as readonly string[]).includes(v);

/** 清单里的一个文件：相对路径与权限位（低 9 位）。 */
export interface SkillEntry {
  path: string;
  mode: number;
}

export interface SkillMeta {
  name: string;
  description: string;
  scope: SkillScope;
  // "local" = Server 上新建；"env:<环境名>" = 从环境纳入。
  source: string;
  // 清单里全部文件的内容哈希。
  hash: string;
  createdAt: string;
  updatedAt: string;
}

// 同步只需要 SkillMeta；库里还记着版本、锁定、来源、启用与上次查到的候选版本。
export interface SkillRecord extends SkillMeta {
  // npm 为包版本，git 为 ref；dir / observed / 手写 skill 不跟踪版本。
  version: string | null;
  // 锁定后库版本固定在此，一切自动行为（更新、补齐）以它为上限。
  lockedVersion: string | null;
  // 手写与旧版「纳入」的副本没有结构化来源。
  origin: SkillSource | null;
  enabled: boolean;
  // 上次向来源查询得到的最新版与候选列表（新到旧），列表接口不联网，靠它判断「可更新」。
  latestVersion: string | null;
  versions: string[];
  checkedAt: string | null;
  // 内容清单（ys-home.md §4）：库只跟踪它自己写进去的文件，清单之外的一律不是内容。observed 没有。
  files: SkillEntry[];
  // 来自 git / npm 时，安装或更新那一刻的内容哈希；与 hash 不同就是被改过（只提醒，不拦截）。
  pristineHash: string | null;
  scripts: ScriptPolicy;
  // SKILL.md 不在了（被删）：库里还留着记录，但退出会话，界面点名提示。observed 的原件不在这里判断。
  missing: boolean;
}

type Row = {
  name: string;
  description: string;
  scope: string;
  source: string;
  hash: string;
  created_at: string;
  updated_at: string;
  version: string | null;
  locked_version: string | null;
  origin: string | null;
  enabled: number;
  latest_version: string | null;
  versions: string | null;
  checked_at: string | null;
  files: string;
  pristine_hash: string | null;
  scripts: string;
};

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const fail = (error: string): { ok: false; error: string } => ({
  ok: false,
  error,
});

const BUILTIN_READONLY = "内置技能随包发布，只读";
const SKIP = new Set(["node_modules", ".git"]);
const MODE_MASK = 0o777;
const DEFAULT_MODE = 0o644;
// 对账的最短间隔：每次运行前都会问一遍，文件没动就别反复读
const RECONCILE_MS = 2000;

const parseEntries = (raw: string): SkillEntry[] => {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v)
      ? v.filter(
          (e): e is SkillEntry =>
            typeof e?.path === "string" && typeof e?.mode === "number",
        )
      : [];
  } catch {
    return [];
  }
};

// skill 库（ADR-0055）：内容在 <ysHome>/skills/<name>/，元数据与文件清单在 SQLite；
// 清单是内容的定义，描述与哈希随清单里的文件重算。
export class SkillStore {
  // 名字 → 上次对账时清单文件的（大小、修改时间、权限位）戳，戳没变就不重读内容
  private readonly stamps = new Map<string, { stamp: string; at: number }>();

  // builtinDir：随包的内置技能所在目录（`<包>/ys/skills`）；名字以保留前缀开头的技能内容在那里，不在库目录里。
  constructor(
    private readonly db: Db,
    private readonly dir: string,
    private readonly builtinDir?: string,
  ) {}

  /** 内置技能：随包、只读，不能卸载、不能改文件；只有启用开关在库里。 */
  isBuiltin(name: string): boolean {
    return this.builtinDir !== undefined && isBuiltinSkill(name);
  }

  private toRecord(r: Row): SkillRecord {
    const origin = parseOrigin(r.origin);
    return {
      name: r.name,
      description: r.description,
      scope: r.scope as SkillScope,
      source: r.source,
      hash: r.hash,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      version: r.version,
      lockedVersion: r.locked_version,
      origin,
      enabled: r.enabled !== 0,
      latestVersion: r.latest_version,
      versions: r.versions ? (JSON.parse(r.versions) as string[]) : [],
      checkedAt: r.checked_at,
      files: parseEntries(r.files),
      pristineHash: r.pristine_hash,
      scripts: r.scripts === "ask" ? "ask" : "allow",
      missing:
        origin?.kind !== "observed" &&
        !existsSync(path.join(this.skillDir(r.name), SKILL_FILE)),
    };
  }

  /** 库目录（`<ysHome>/skills`）：本机命令里 `$YS_SKILLS` 指向它。 */
  get root(): string {
    return this.dir;
  }

  list(): SkillRecord[] {
    return (
      this.db.prepare("SELECT * FROM skills ORDER BY name").all() as Row[]
    ).map((r) => this.toRecord(r));
  }

  get(name: string): SkillRecord | undefined {
    const r = this.db
      .prepare("SELECT * FROM skills WHERE name = ?")
      .get(name) as Row | undefined;
    return r && this.toRecord(r);
  }

  skillDir(name: string) {
    return path.join(
      this.isBuiltin(name) ? (this.builtinDir as string) : this.dir,
      name,
    );
  }

  /**
   * 启动时对账随包的内置技能：包里有的登记一行（全局、缺省启用，已有的保留启用开关），
   * 内容与描述按包目录里的文件重算（升级后跟着变）；包里没了的行删掉。目录里不合规直接抛出：那是打包错误。
   */
  ensureBuiltin(): void {
    if (!this.builtinDir) return;
    const present = new Set<string>();
    for (const e of readdirSync(this.builtinDir, { withFileTypes: true })) {
      if (!e.isDirectory() || !isBuiltinSkill(e.name)) continue;
      const files = readSkillDir(path.join(this.builtinDir, e.name));
      const checked = this.check(e.name, files, true);
      if (!checked.ok)
        throw new Error(`内置技能 ${e.name} 不合规：${checked.error}`);
      present.add(e.name);
      if (this.get(e.name)) this.refresh(e.name, this.entriesOf(files));
      else
        this.insert(
          e.name,
          "global",
          "builtin",
          checked.value,
          hashFiles(files),
          this.entriesOf(files),
          {},
        );
    }
    for (const r of this.list())
      if (this.isBuiltin(r.name) && !present.has(r.name)) this.remove(r.name);
  }

  // 库里某个 skill 的全部内容文件：清单里的，读不到的跳过。
  files(name: string): SkillFile[] {
    const rec = this.get(name);
    if (!rec) return [];
    const root = this.skillDir(name);
    const out: SkillFile[] = [];
    for (const e of rec.files) {
      try {
        out.push({
          path: e.path,
          content: readFileSync(path.join(root, ...e.path.split("/"))),
          mode: e.mode,
        });
      } catch {}
    }
    return out;
  }

  // 校验整套文件（SKILL.md、体量）；通过返回描述。
  private check(
    name: string,
    files: SkillFile[],
    builtin = false,
  ): Result<string> {
    const md = files.find((f) => f.path === SKILL_FILE);
    if (!md) return fail(`缺少 ${SKILL_FILE}`);
    const check = checkSkillMd(name, md.content.toString("utf8"), builtin);
    if (check.errors.length > 0) return fail(check.errors.join("；"));
    const big = sizeProblem(files);
    if (big) return fail(big);
    return { ok: true, value: check.description ?? "" };
  }

  // 整套文件先写到临时目录再改名，失败不留半成品；已有同名目录被整体替换。
  private writeDir(name: string, files: SkillFile[]): Result<true> {
    // 惰性建目录：没人用 skill 时 ysHome 里不多出空目录。
    mkdirSync(this.dir, { recursive: true });
    const tmp = mkdtempSync(path.join(this.dir, ".tmp-"));
    try {
      for (const f of files) {
        const rel = safeRelPath(f.path);
        if (!rel) {
          rmSync(tmp, { recursive: true, force: true });
          return fail(`非法文件路径：${f.path}`);
        }
        const target = path.join(tmp, rel);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, f.content);
        // 不受 umask 收窄：脚本的可执行位要原样带着
        chmodSync(target, (f.mode ?? DEFAULT_MODE) & MODE_MASK);
      }
      rmSync(this.skillDir(name), { recursive: true, force: true });
      renameSync(tmp, this.skillDir(name));
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
    this.stamps.delete(name);
    return { ok: true, value: true };
  }

  private entriesOf = (files: SkillFile[]): SkillEntry[] =>
    files.map((f) => ({
      path: f.path,
      mode: (f.mode ?? DEFAULT_MODE) & MODE_MASK,
    }));

  // 新建；origin / version 由安装流程给出，手写与旧版纳入的没有。
  create(
    name: string,
    scope: SkillScope,
    source: string,
    files: SkillFile[],
    extra: { version?: string | null; origin?: SkillSource | null } = {},
  ): Result<SkillRecord> {
    if (this.get(name)) return fail("同名 skill 已存在");
    const checked = this.check(name, files);
    if (!checked.ok) return checked;
    const written = this.writeDir(name, files);
    if (!written.ok) return written;
    return this.insert(
      name,
      scope,
      source,
      checked.value,
      hashFiles(files),
      this.entriesOf(files),
      extra,
    );
  }

  // 原地登记（observed）：内容留在环境里，库只记元数据，不写文件。
  register(
    name: string,
    scope: SkillScope,
    source: string,
    description: string,
    hash: string,
    origin: SkillSource,
  ): Result<SkillRecord> {
    if (this.get(name)) return fail("同名 skill 已存在");
    return this.insert(name, scope, source, description, hash, [], {
      origin,
      version: null,
    });
  }

  // 目录已经在库目录里（agent 经 ys 写出来的）：SKILL.md 合法就登记成本地技能，
  // 当前目录里的文件（点开头与 node_modules 之外）算内容；没有来源、没有版本。
  registerLocal(name: string): Result<SkillRecord> {
    if (this.get(name)) return fail("同名 skill 已存在");
    const root = this.skillDir(name);
    let files: SkillFile[];
    try {
      files = readSkillDir(root);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    const checked = this.check(name, files);
    if (!checked.ok) return checked;
    return this.insert(
      name,
      "project",
      "local",
      checked.value,
      hashFiles(files),
      this.entriesOf(files),
      {},
    );
  }

  private insert(
    name: string,
    scope: SkillScope,
    source: string,
    description: string,
    hash: string,
    entries: SkillEntry[],
    extra: { version?: string | null; origin?: SkillSource | null },
  ): Result<SkillRecord> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO skills (name, description, scope, source, hash, created_at, updated_at, version, origin, files, pristine_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        name,
        description,
        scope,
        source,
        hash,
        now,
        now,
        extra.version ?? null,
        extra.origin ? JSON.stringify(extra.origin) : null,
        JSON.stringify(entries),
        isTracked(extra.origin ?? null) ? hash : null,
      );
    return { ok: true, value: this.get(name) as SkillRecord };
  }

  // 更新 / 锁定到某版本：整套文件换成来源里的新内容，同时记下版本。
  replace(
    name: string,
    files: SkillFile[],
    patch: {
      version: string | null;
      latestVersion?: string | null;
      origin?: SkillSource;
    },
  ): Result<SkillRecord> {
    const rec = this.get(name);
    if (!rec) return fail("skill 不存在");
    const checked = this.check(name, files);
    if (!checked.ok) return checked;
    const written = this.writeDir(name, files);
    if (!written.ok) return written;
    const hash = hashFiles(files);
    const origin = patch.origin ?? rec.origin;
    this.db
      .prepare(
        `UPDATE skills SET description = ?, hash = ?, version = ?,
           latest_version = COALESCE(?, latest_version), origin = COALESCE(?, origin),
           files = ?, pristine_hash = ?, updated_at = ? WHERE name = ?`,
      )
      .run(
        checked.value,
        hash,
        patch.version,
        patch.latestVersion ?? null,
        patch.origin ? JSON.stringify(patch.origin) : null,
        JSON.stringify(this.entriesOf(files)),
        isTracked(origin) ? hash : null,
        new Date().toISOString(),
        name,
      );
    return { ok: true, value: this.get(name) as SkillRecord };
  }

  // observed 的内容在环境里，描述与哈希随原件刷新。
  setObserved(name: string, description: string, hash: string): void {
    this.db
      .prepare(
        "UPDATE skills SET description = ?, hash = ?, updated_at = ? WHERE name = ?",
      )
      .run(description, hash, new Date().toISOString(), name);
  }

  setLocked(name: string, version: string | null): void {
    this.db
      .prepare("UPDATE skills SET locked_version = ? WHERE name = ?")
      .run(version, name);
  }

  setEnabled(name: string, enabled: boolean): void {
    this.db
      .prepare("UPDATE skills SET enabled = ? WHERE name = ?")
      .run(enabled ? 1 : 0, name);
  }

  setScripts(name: string, scripts: ScriptPolicy): void {
    this.db
      .prepare("UPDATE skills SET scripts = ? WHERE name = ?")
      .run(scripts, name);
  }

  // 记下向来源查到的候选版本（新到旧）；列表接口靠它判断「可更新」。
  setVersions(name: string, versions: string[]): void {
    this.db
      .prepare(
        "UPDATE skills SET latest_version = ?, versions = ?, checked_at = ? WHERE name = ?",
      )
      .run(
        versions[0] ?? null,
        JSON.stringify(versions),
        new Date().toISOString(),
        name,
      );
  }

  // 目标路径必须落在 skill 目录内（含符号链接解析后）。
  private inside(name: string, rel: string): string | null {
    const safe = safeRelPath(rel);
    if (!safe) return null;
    let root: string;
    try {
      root = realpathSync(this.skillDir(name));
    } catch {
      return null;
    }
    const target = path.join(root, safe);
    let probe = path.dirname(target);
    while (probe.length > root.length) {
      try {
        probe = realpathSync(probe);
        break;
      } catch {
        probe = path.dirname(probe);
      }
    }
    return probe === root || probe.startsWith(root + path.sep) ? target : null;
  }

  // 只读清单里的文件：清单之外的不是内容（详情页与接口都看不到）。
  readFile(name: string, rel: string): Buffer | null {
    const rec = this.get(name);
    if (!rec?.files.some((f) => f.path === rel)) return null;
    const target = this.inside(name, rel);
    if (!target) return null;
    try {
      return lstatSync(target).isFile() ? readFileSync(target) : null;
    } catch {
      return null;
    }
  }

  // 写入单个文件并登记进清单；写 SKILL.md 时先校验，不合规不落盘。
  writeFile(name: string, rel: string, content: Buffer): Result<SkillRecord> {
    if (this.isBuiltin(name)) return fail(BUILTIN_READONLY);
    const rec = this.get(name);
    if (!rec) return fail("skill 不存在");
    const target = this.inside(name, rel);
    if (!target) return fail("非法文件路径");
    if (rel === SKILL_FILE) {
      const check = checkSkillMd(name, content.toString("utf8"));
      if (check.errors.length > 0) return fail(check.errors.join("；"));
    }
    const next = [
      ...this.files(name).filter((f) => f.path !== rel),
      { path: rel, content },
    ];
    const big = sizeProblem(next);
    if (big) return fail(big);
    try {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    } catch {
      return fail("无法写入该路径（与已有文件冲突？）");
    }
    return { ok: true, value: this.noteWritten(name, rel) ?? rec };
  }

  removeFile(name: string, rel: string): Result<SkillRecord> {
    if (this.isBuiltin(name)) return fail(BUILTIN_READONLY);
    if (!this.get(name)) return fail("skill 不存在");
    if (rel === SKILL_FILE) return fail(`不能删除 ${SKILL_FILE}`);
    const target = this.inside(name, rel);
    if (!target) return fail("非法文件路径");
    rmSync(target, { force: true });
    return { ok: true, value: this.refresh(name) };
  }

  // 库目录里刚写好一个文件或搬进一个目录（界面编辑、经 ys 写入）：里面的文件登记进清单，重算描述与哈希。
  // observed 的内容不在库目录里，不登记。
  noteWritten(name: string, rel: string): SkillRecord | undefined {
    const rec = this.get(name);
    if (!rec || rec.origin?.kind === "observed" || safeRelPath(rel) === null)
      return rec;
    const root = this.skillDir(name);
    const found: SkillEntry[] = [];
    const walk = (relPath: string) => {
      const full = path.join(root, ...relPath.split("/"));
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st?.isFile())
        found.push({ path: relPath, mode: st.mode & MODE_MASK });
      else if (st?.isDirectory())
        for (const e of readdirSync(full))
          if (!e.startsWith(".") && !SKIP.has(e)) walk(`${relPath}/${e}`);
    };
    walk(rel);
    if (found.length === 0) return rec;
    const paths = new Set(found.map((f) => f.path));
    return this.refresh(name, [
      ...rec.files.filter((f) => !paths.has(f.path)),
      ...found,
    ]);
  }

  // 按清单里文件的磁盘内容重算描述与哈希；清单里读不到的文件顺手去掉（SKILL.md 例外：它没了技能就是「缺失」）。
  private refresh(name: string, entries?: SkillEntry[]): SkillRecord {
    const rec = this.get(name) as SkillRecord;
    const root = this.skillDir(name);
    const kept: SkillEntry[] = [];
    const files: SkillFile[] = [];
    for (const e of entries ?? rec.files) {
      const full = path.join(root, ...e.path.split("/"));
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st?.isFile()) {
        if (e.path === SKILL_FILE) kept.push(e);
        continue;
      }
      const mode = st.mode & MODE_MASK;
      kept.push({ path: e.path, mode });
      files.push({ path: e.path, content: readFileSync(full), mode });
    }
    const md = files.find((f) => f.path === SKILL_FILE);
    const description = md
      ? (checkSkillMd(name, md.content.toString("utf8")).description ??
        rec.description)
      : rec.description;
    this.db
      .prepare(
        "UPDATE skills SET description = ?, hash = ?, files = ?, updated_at = ? WHERE name = ?",
      )
      .run(
        description,
        hashFiles(files),
        JSON.stringify(kept),
        new Date().toISOString(),
        name,
      );
    this.stamps.delete(name);
    return this.get(name) as SkillRecord;
  }

  // 对账：清单里的文件被改（任何方式，包括 bash）按哈希发现，被删等于从内容里去掉。
  // 只看清单里文件的戳（大小、修改时间、权限位），没变就不读内容；observed 没有清单，不管。
  reconcile(name: string, force = false): SkillRecord | undefined {
    const rec = this.get(name);
    if (!rec || rec.origin?.kind === "observed") return rec;
    const last = this.stamps.get(name);
    const now = Date.now();
    if (!force && last && now - last.at < RECONCILE_MS) return rec;
    const stamp = this.stampOf(rec);
    if (last?.stamp === stamp) {
      this.stamps.set(name, { stamp, at: now });
      return rec;
    }
    const next = this.refresh(name);
    // refresh 清了戳；对账之后的状态就是新的基线
    this.stamps.set(name, { stamp: this.stampOf(next), at: now });
    return next;
  }

  private stampOf(rec: SkillRecord): string {
    const root = this.skillDir(rec.name);
    return rec.files
      .map((e) => {
        const st = lstatSync(path.join(root, ...e.path.split("/")), {
          throwIfNoEntry: false,
        });
        return st?.isFile()
          ? `${e.path}:${st.size}:${st.mtimeMs}:${st.mode & MODE_MASK}`
          : `${e.path}:-`;
      })
      .join("\n");
  }

  // 全部技能对账一遍（启动时与列表前）。
  reconcileAll(force = false): SkillRecord[] {
    return this.list().map((r) => this.reconcile(r.name, force) ?? r);
  }

  setScope(name: string, scope: SkillScope): SkillRecord | undefined {
    this.db
      .prepare("UPDATE skills SET scope = ?, updated_at = ? WHERE name = ?")
      .run(scope, new Date().toISOString(), name);
    return this.get(name);
  }

  remove(name: string): boolean {
    const r = this.db.prepare("DELETE FROM skills WHERE name = ?").run(name);
    if (r.changes === 0) return false;
    this.db
      .prepare(
        "DELETE FROM workspace_capabilities WHERE kind = 'skill' AND name = ?",
      )
      .run(name);
    // 内置技能的目录在包里，只删登记
    if (!this.isBuiltin(name))
      rmSync(this.skillDir(name), { recursive: true, force: true });
    this.stamps.delete(name);
    return true;
  }
}
