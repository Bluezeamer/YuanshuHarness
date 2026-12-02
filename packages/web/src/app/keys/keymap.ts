// 当前键位 = 动作表里的默认键 + 服务端存的「改过的键位」（overrides：动作 id → 组合键串，"" = 取消绑定）。
// 监听方用 matchKey(e, scope) 问「这次按键是哪个动作」；界面用 useKeyHints 取显示名。纯函数在前，模块级 store 在后。
import { useSyncExternalStore } from "react";
import { isMac } from "../../ui/platform";
import { ACTIONS, type Action, type ActionId, type Scope } from "./actions";
import {
  type Combo,
  comboLabel,
  type KeyLike,
  matchCombo,
  overlaps,
  parseCombo,
} from "./combo";

export type Overrides = Readonly<Record<string, string>>;

export interface KeyHit {
  id: ActionId;
  /** 数字族动作按下的数字（1…9），其余为 null */
  n: number | null;
}

/** 动作当前的组合键；null = 已取消绑定。存的写法坏了回到默认键 */
export function comboOf(overrides: Overrides, def: Action): Combo | null {
  const raw = overrides[def.id] ?? def.default;
  if (raw === "") return null;
  return parseCombo(raw) ?? parseCombo(def.default);
}

export function matchAction(
  overrides: Overrides,
  e: KeyLike,
  mac: boolean,
  scope: Scope,
): KeyHit | null {
  for (const a of ACTIONS) {
    if (a.scope !== scope) continue;
    const c = comboOf(overrides, a);
    const hit = c && matchCombo(c, e, mac);
    if (hit) return { id: a.id, n: hit.n };
  }
  return null;
}

/** 这个组合已被哪个动作占着（self 自己除外）；两个范围的键共用一套按键，所以不分范围 */
export function conflictOf(
  overrides: Overrides,
  self: ActionId,
  combo: Combo,
): Action | null {
  for (const a of ACTIONS) {
    if (a.id === self) continue;
    const c = comboOf(overrides, a);
    if (c && overlaps(c, combo)) return a;
  }
  return null;
}

/** 动作当前键位的显示文字；取消绑定返回 undefined */
export function hintOf(
  overrides: Overrides,
  id: ActionId,
  mac: boolean,
): string | undefined {
  const def = ACTIONS.find((a) => a.id === id);
  const c = def && comboOf(overrides, def);
  return c ? comboLabel(c, mac) : undefined;
}

// ── 模块级 store：Shell 载入服务端键位后写进来，监听方现读，设置页保存后也写这里 ──

let current: Overrides = {};
const listeners = new Set<() => void>();

export const keymapStore = {
  get: (): Overrides => current,
  set(next: Overrides): void {
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    current = next;
    for (const l of listeners) l();
  },
  subscribe(cb: () => void): () => void {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
};

export const matchKey = (e: KeyboardEvent, scope: Scope): KeyHit | null =>
  matchAction(current, e, isMac(navigator.platform), scope);

/** 界面里显示快捷键提示用：键位变了会重渲染；取消绑定的动作返回 undefined */
export function useKeyHints(): (id: ActionId) => string | undefined {
  const overrides = useSyncExternalStore(
    keymapStore.subscribe,
    keymapStore.get,
  );
  const mac = isMac(navigator.platform);
  return (id) => hintOf(overrides, id, mac);
}
