import { useEffect, useState } from "react";
import type { Action } from "../../../app/keys/actions";
import { comboParts, eventCombo } from "../../../app/keys/combo";
import { comboOf, type Overrides } from "../../../app/keys/keymap";
import { Button, Kbd, SettingRow } from "../../../ui";
import { assign, isCustom, reset, unbind } from "./model";

const hasModifier = (e: KeyboardEvent) =>
  e.ctrlKey || e.altKey || e.metaKey || e.shiftKey;

/**
 * 一个动作一行：点键位按钮进入录键，按下新组合即生效（进草稿，保存条保存）；Esc 取消，Backspace 取消绑定。
 * 录键时的按键在捕获阶段就地吃掉，免得触发别的快捷键。
 */
export function KeyRow({
  def,
  draft,
  setDraft,
  mac,
}: {
  def: Action;
  draft: Overrides;
  setDraft(next: Overrides): void;
  mac: boolean;
}) {
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const combo = comboOf(draft, def);
  const custom = isCustom(draft, def.id);

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecording(false);
        setError(undefined);
        return;
      }
      if ((e.key === "Backspace" || e.key === "Delete") && !hasModifier(e)) {
        setDraft(unbind(draft, def));
        setRecording(false);
        setError(undefined);
        return;
      }
      const pressed = eventCombo(e, mac);
      if (!pressed) return; // 修饰键还没配上主键
      const r = assign(draft, def, pressed);
      if ("error" in r) {
        setError(r.error);
        return;
      }
      setDraft(r.draft);
      setRecording(false);
      setError(undefined);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, draft, def, mac, setDraft]);

  const doReset = () => {
    const r = reset(draft, def);
    if ("error" in r) setError(r.error);
    else {
      setDraft(r.draft);
      setError(undefined);
    }
  };

  return (
    <SettingRow
      label={def.label}
      description={
        recording ? "按下新的组合键；Esc 取消，Backspace 取消绑定" : def.note
      }
      error={error}
    >
      <div className="st-kb-ctl">
        <Button
          variant="outline"
          size="sm"
          className="st-kb-key"
          aria-label={`${def.label}：${combo ? comboParts(combo, mac).join("+") : "未设置"}，点击修改`}
          data-recording={recording || undefined}
          onClick={() => {
            setError(undefined);
            setRecording(true);
          }}
          onBlur={() => {
            setRecording(false);
            setError(undefined);
          }}
        >
          {recording ? (
            <span className="st-kb-wait t-aux">按下新的组合键…</span>
          ) : combo ? (
            <span className="st-kb-keys">
              {comboParts(combo, mac).map((p) => (
                <Kbd key={p}>{p}</Kbd>
              ))}
            </span>
          ) : (
            <span className="st-kb-none t-aux">未设置</span>
          )}
        </Button>
        {custom && (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`${def.label}：恢复默认键`}
            onClick={doReset}
          >
            恢复默认
          </Button>
        )}
      </div>
    </SettingRow>
  );
}
