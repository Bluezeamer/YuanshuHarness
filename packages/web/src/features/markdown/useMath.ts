// 公式的渲染插件：文本里有公式才去加载 KaTeX（连同它的样式与字体），加载好之前公式显示 remark-math 解析出的 TeX 原文，
// 加载好后换成排版结果；失败（离线、被拦）就一直是原文，不影响别的内容。加载只发生一次，之后各处共用。
import { useEffect, useState } from "react";
import type { Options } from "react-markdown";
import { hasMath, texDelimiters } from "./math";
import { REMARK_PLAIN, REMARK_PLUGINS } from "./remark";

/** 要追加给 react-markdown 的 rehype 插件 */
export type MathRehype = NonNullable<Options["rehypePlugins"]>;

let loaded: MathRehype | null = null;
let pending: Promise<MathRehype | null> | null = null;

const load = (): Promise<MathRehype | null> => {
  // try 要包住整个 import()：构建把它换成「先预加载样式与脚本、再 import」的包装，样式预加载失败是在包装里抛的
  pending ??= (async () => {
    try {
      loaded = (await import("./katexPlugin")).MATH_REHYPE;
      return loaded;
    } catch {
      pending = null; // 下次有公式时再试
      return null;
    }
  })();
  return pending;
};

/** enabled：这段文本里可能有公式（hasMath）；返回要追加的 rehype 插件，没加载好是 null */
export function useMathRehype(enabled: boolean): MathRehype | null {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!enabled || loaded) return;
    let live = true;
    void load().then((p) => {
      if (live && p) bump((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [enabled]);
  return enabled ? loaded : null;
}

/**
 * 一段文本交给 react-markdown 之前的公式配置：enabled 为 false（用户气泡、画布卡片）时公式不参与，`$` 保持原样。
 * baseRehype 是调用方自己的 rehype 插件（复制用的偏移标注），公式的插件追加在它后面。
 * streaming（正在流式输出）时公式只显示 TeX 原文、定稿后排版一次：半截公式不闪红字，也省得每个 token 重排所有公式
 * （同围栏代码块的规则）；KaTeX 照常提前加载。
 */
export function useMath(
  text: string,
  enabled: boolean,
  baseRehype: MathRehype,
  streaming = false,
) {
  const has = enabled && hasMath(text);
  const extra = useMathRehype(has);
  return {
    source: has ? texDelimiters(text) : text,
    remarkPlugins: enabled ? REMARK_PLUGINS : REMARK_PLAIN,
    rehypePlugins: extra && !streaming ? [...baseRehype, ...extra] : baseRehype,
  };
}
