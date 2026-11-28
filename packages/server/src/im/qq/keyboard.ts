// 把网关给的选项画成 QQ 的内联键盘（设计见 docs/model/im.md §7、§11）：最多 10 个、每行 2 个，
// 点击产生 INTERACTION_CREATE，适配器再把 button_data 交给网关。文字形式总由网关另发。

import type { InlineKeyboard } from "@tencent-connect/qqbot-nodejs";

/** 平台单条消息最多 10 个按钮。 */
const MAX_BUTTONS = 10;
/** 每行几个按钮。 */
const PER_ROW = 2;
/** 按钮文字上限（平台限制 ≤10 字）。 */
const LABEL_MAX = 10;

/** `type: 1` = 回调按钮（点击推 INTERACTION_CREATE）；`type: 2` 是指令按钮，别用。 */
const ACTION_CALLBACK = 1;
/** 所有人可点。 */
const PERMISSION_ALL = 2;

type Rows = InlineKeyboard["content"]["rows"];
type Buttons = Rows[number]["buttons"];

export function keyboardOf(
  choices: { value: string; label: string }[],
): InlineKeyboard {
  const rows: Rows = [];
  for (const [i, choice] of choices.slice(0, MAX_BUTTONS).entries()) {
    // 按码点截，不切坏 emoji 的代理对。
    const label = [...choice.label].slice(0, LABEL_MAX).join("");
    const button: Buttons[number] = {
      id: String(i + 1),
      render_data: { label, visited_label: label, style: 1 },
      action: {
        type: ACTION_CALLBACK,
        permission: { type: PERMISSION_ALL },
        data: choice.value,
      },
    };
    const row: Rows[number] | undefined = rows.at(-1);
    if (row && row.buttons.length < PER_ROW) row.buttons.push(button);
    else rows.push({ buttons: [button] });
  }
  return { content: { rows } };
}
