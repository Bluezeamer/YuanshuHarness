// 快捷键的自定义键位（meta 表 key/value，一份 JSON）：动作 id → 组合键串。没写的动作用客户端内置的默认键，
// 所以这里只存「改过的」；空串 = 明确取消绑定。键位表归 Server，换浏览器 / 设备都是同一份。
// 组合键串由客户端解析（web `app/keys/combo.ts`）：修饰键按 Mod、Alt、Shift 的顺序，再接 KeyboardEvent.code，
// 如 "Mod+Shift+KeyO"、"Alt+Backquote"；数字族写 "Alt+Digit"（匹配 1…9）。这里只校验形状，不认识具体动作。
import type { Db } from "./db.js";

const KEY_KEYBINDINGS = "keybindings";

export const KEYBINDINGS_MAX = 64;
const ID = /^[a-z][a-zA-Z0-9.]{0,47}$/;
const COMBO = /^(Mod\+)?(Alt\+)?(Shift\+)?[A-Z][A-Za-z0-9]{0,15}$/;

export type Keybindings = Record<string, string>;

/** 完整校验一份键位表（PUT 与读库都走它）。 */
export function isKeybindings(v: unknown): v is Keybindings {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const entries = Object.entries(v);
  return (
    entries.length <= KEYBINDINGS_MAX &&
    entries.every(
      ([id, combo]) =>
        ID.test(id) &&
        typeof combo === "string" &&
        (combo === "" || COMBO.test(combo)),
    )
  );
}

export class KeybindingsStore {
  constructor(private readonly db: Db) {}

  get(): Keybindings {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(KEY_KEYBINDINGS) as { value: string } | undefined;
    if (!row) return {};
    try {
      const v: unknown = JSON.parse(row.value);
      return isKeybindings(v) ? v : {};
    } catch {
      return {};
    }
  }

  /** 整份替换；空表就删掉这一行 */
  set(value: Keybindings): void {
    if (Object.keys(value).length === 0)
      this.db.prepare("DELETE FROM meta WHERE key = ?").run(KEY_KEYBINDINGS);
    else
      this.db
        .prepare(
          "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(KEY_KEYBINDINGS, JSON.stringify(value));
  }
}
