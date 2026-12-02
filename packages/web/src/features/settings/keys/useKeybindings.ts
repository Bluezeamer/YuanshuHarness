// 键位的读取与保存：存在 Server 上（/keybindings），换浏览器 / 设备同一份；保存成功后顺手更新本页签正在用的键位表。
import { useCallback, useEffect, useState } from "react";
import { ApiError, loadToken } from "../../../api/http";
import { getKeybindings, putKeybindings } from "../../../api/keybindings";
import { keymapStore, type Overrides } from "../../../app/keys/keymap";
import { describeError } from "../providers/errors";

export type KeysState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; saved: Overrides };

const messageOf = (e: unknown): string =>
  e instanceof ApiError && e.code === "invalid_keybindings"
    ? "键位表不合法，请刷新页面后重试。"
    : describeError(e).message;

export function useKeybindings() {
  const [state, setState] = useState<KeysState>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt 只用来触发重试
  useEffect(() => {
    let alive = true;
    setState({ phase: "loading" });
    getKeybindings(loadToken()).then(
      (r) => alive && setState({ phase: "ready", saved: r.bindings }),
      (e) => alive && setState({ phase: "error", message: messageOf(e) }),
    );
    return () => {
      alive = false;
    };
  }, [attempt]);

  /** 返回 null = 成功，否则是给人看的一句话（useDraft 的约定）。 */
  const save = async (draft: Overrides): Promise<string | null> => {
    try {
      const r = await putKeybindings(loadToken(), { ...draft });
      keymapStore.set(r.bindings);
      setState({ phase: "ready", saved: r.bindings });
      return null;
    } catch (e) {
      return messageOf(e);
    }
  };

  return {
    state,
    retry: useCallback(() => setAttempt((n) => n + 1), []),
    save,
  };
}
