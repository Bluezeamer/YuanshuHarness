import type { AppKind, AppOrigin, AppRecord } from "../apps/types.js";
import type { Db } from "./db.js";

// 内部应用的登记（设计见 docs/model/apps.md §2）：名字、类型、转发端口、来源；内容在 ysHome 的文件里。

type Row = {
  name: string;
  kind: AppKind;
  local_port: number;
  enabled: number;
  origin: string;
  created_at: string;
};

const toRecord = (r: Row): AppRecord => ({
  name: r.name,
  kind: r.kind,
  localPort: r.local_port,
  enabled: r.enabled === 1,
  origin: JSON.parse(r.origin) as AppOrigin,
  createdAt: r.created_at,
});

export class AppStore {
  constructor(private readonly db: Db) {}

  list(): AppRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM apps ORDER BY name")
      .all() as Row[];
    return rows.map(toRecord);
  }

  get(name: string): AppRecord | undefined {
    const r = this.db.prepare("SELECT * FROM apps WHERE name = ?").get(name) as
      | Row
      | undefined;
    return r ? toRecord(r) : undefined;
  }

  insert(app: AppRecord): void {
    this.db
      .prepare(
        `INSERT INTO apps (name, kind, local_port, enabled, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        app.name,
        app.kind,
        app.localPort,
        app.enabled ? 1 : 0,
        JSON.stringify(app.origin),
        app.createdAt,
      );
  }

  setKind(name: string, kind: AppKind): void {
    this.db.prepare("UPDATE apps SET kind = ? WHERE name = ?").run(kind, name);
  }

  setEnabled(name: string, enabled: boolean): void {
    this.db
      .prepare("UPDATE apps SET enabled = ? WHERE name = ?")
      .run(enabled ? 1 : 0, name);
  }

  remove(name: string): boolean {
    return (
      this.db.prepare("DELETE FROM apps WHERE name = ?").run(name).changes > 0
    );
  }

  /** 已分给应用的转发端口；转发分配端口时要避开。 */
  ports(): number[] {
    return (
      this.db.prepare("SELECT local_port FROM apps").all() as {
        local_port: number;
      }[]
    ).map((r) => r.local_port);
  }
}
