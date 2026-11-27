// 渲染态（所见即所得式编辑，设计见 docs/model/wysiwyg.md）：文档永远是 md 原文，装饰只改显示。
// 这个入口整块动态引入（mountEditor），不进入口包。
import type { Extension } from "@codemirror/state";
import type { ImageBase } from "../imageRef";
import { proseAttributes, proseTheme, renderedHighlight } from "./appearance";
import { liveDecorations } from "./decorate";
import { type InteractOptions, liveInteractions } from "./interact";
import "./live.css";

export { formatKeymap } from "./format";
export { liveMarkdown } from "./language";

export interface RenderedOptions extends InteractOptions {
  profile: "doc" | "card";
  /** 相对图片地址相对于谁；不给就没有图片（卡片） */
  imageBase?: ImageBase;
}

/** 渲染态的整套外观：装饰、交互、阅读排版；源码模式整个换掉它 */
export function renderedLook({
  profile,
  imageBase,
  ...rest
}: RenderedOptions): Extension {
  return [
    proseTheme(profile),
    proseAttributes,
    renderedHighlight,
    liveDecorations({ profile, ...(imageBase ? { imageBase } : {}) }),
    liveInteractions(rest),
  ];
}
