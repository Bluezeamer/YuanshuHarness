// 把服务端存的键位载进 keymapStore：挂载时取一次，之后窗口回到前台时再取（别的浏览器改了键位，这边跟着变）。
// 取不到就沿用手上的（默认键或上一次取到的），不打扰用户。
import { useEffect } from "react";
import { getKeybindings } from "../../api/keybindings";
import { keymapStore } from "./keymap";

export function useKeymapSync(token: string | null): void {
  useEffect(() => {
    let alive = true;
    const load = () =>
      getKeybindings(token).then(
        (r) => alive && keymapStore.set(r.bindings),
        () => {},
      );
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    void load();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [token]);
}
