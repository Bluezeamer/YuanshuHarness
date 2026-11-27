// 标签的「输入焦点」：窗格被键盘聚焦（Alt+方向键、F6）后光标该落在哪，由各标签在挂载期间自己登记
// （对话输入框、终端、文件编辑器）；没登记、或登记的这会儿聚焦不上，就落在窗格当前标签的页签按钮上。
// 标签 id 由 layout/TabBody 经上下文提供，登记的组件不用知道它。
import { createContext, useContext, useEffect, useRef } from "react";

const TabIdContext = createContext<string | null>(null);
export const TabFocusProvider = TabIdContext.Provider;

const targets = new Map<string, () => boolean>();

/** 登记本标签的输入焦点；focus 聚焦上了返回 true，这会儿没有可聚焦的输入（如只读）返回 false */
export function useTabFocus(focus: () => boolean): void {
  const id = useContext(TabIdContext);
  const latest = useRef(focus);
  latest.current = focus;
  useEffect(() => {
    if (id === null) return;
    const run = () => latest.current();
    targets.set(id, run);
    return () => {
      if (targets.get(id) === run) targets.delete(id);
    };
  }, [id]);
}

/** 把键盘焦点交给标签的输入；没登记或没聚焦上返回 false */
export const focusTabInput = (id: string): boolean =>
  targets.get(id)?.() ?? false;
