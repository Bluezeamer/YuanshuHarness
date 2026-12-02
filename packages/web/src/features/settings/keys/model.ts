// 快捷键设置的草稿逻辑：纯函数，页面只管渲染与录键。草稿 = 改过的键位（动作 id → 组合键串，"" = 取消绑定），
// 与服务端存的同形；改回默认键的那一项会从草稿里拿掉，这样以后默认键调整时没改过的人跟着走。
import { ACTIONS, type Action, type ActionId } from "../../../app/keys/actions";
import {
  type Combo,
  comboProblem,
  DIGITS,
  formatCombo,
} from "../../../app/keys/combo";
import { comboOf, conflictOf, type Overrides } from "../../../app/keys/keymap";

/** 按分组归并动作，组与组内的顺序都沿用动作表 */
export function groupedActions(): { group: string; actions: Action[] }[] {
  const out: { group: string; actions: Action[] }[] = [];
  for (const a of ACTIONS) {
    const g = out.find((x) => x.group === a.group);
    if (g) g.actions.push(a);
    else out.push({ group: a.group, actions: [a] });
  }
  return out;
}

/** 这一项和默认键不一样（改过键、或取消了绑定） */
export const isCustom = (draft: Overrides, id: ActionId): boolean =>
  draft[id] !== undefined;

export type Assigned = { draft: Overrides } | { error: string };

function withOverride(draft: Overrides, def: Action, raw: string): Overrides {
  const { [def.id]: _drop, ...rest } = draft;
  return raw === def.default ? rest : { ...rest, [def.id]: raw };
}

/**
 * 把录到的组合键给某个动作。数字族动作只收「修饰键 + 数字键」，并折成数字族；
 * 其余动作按录到的键原样存。不能当快捷键或已被别的动作占着就给原因，草稿不变。
 */
export function assign(
  draft: Overrides,
  def: Action,
  pressed: Combo,
): Assigned {
  let combo = pressed;
  if (def.digits) {
    if (!/^Digit[1-9]$/.test(pressed.code))
      return { error: "这一项要按一个数字键（1…9），例如 Alt+1" };
    combo = { ...pressed, code: DIGITS };
  }
  const problem = comboProblem(combo);
  if (problem) return { error: problem };
  const other = conflictOf(draft, def.id, combo);
  if (other) return { error: `已被「${other.label}」使用` };
  return { draft: withOverride(draft, def, formatCombo(combo)) };
}

/** 取消绑定：这个动作不再有快捷键（命令面板与菜单里仍然能用） */
export const unbind = (draft: Overrides, def: Action): Overrides =>
  withOverride(draft, def, "");

/** 恢复默认键；默认键已被别的动作改去用了就给原因 */
export function reset(draft: Overrides, def: Action): Assigned {
  const base = comboOf({}, def);
  const other = base && conflictOf(draft, def.id, base);
  if (other) return { error: `默认键已被「${other.label}」使用，先改掉那一项` };
  return { draft: withOverride(draft, def, def.default) };
}

/** 全部恢复默认 */
export const resetAll = (): Overrides => ({});
