import { fireEvent, render } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { expect, test } from "vitest";
import { ImageBlock } from "./ImageBlock";
import { imageKey, loadImage } from "./imageCache";
import type { ImageBase } from "./imageRef";

const base: ImageBase = { kind: "file", env: "h1", dir: "/w" };

// 服务端渲染没有 effect：看到的就是第一帧
test("缓存里有这张图：第一帧就是图（光标挪进挪出时不闪「图片加载中」）；没有才是加载中", async () => {
  const first = renderToString(<ImageBlock src="a.png" base={base} />);
  expect(first).toContain("图片加载中");
  await loadImage(imageKey("a.png", undefined, base), async () => ({
    blob: new Blob(["x"]),
    name: "a.png",
    sig: "1:1",
  }));
  const warm = renderToString(<ImageBlock src="a.png" base={base} />);
  expect(warm).toContain("<img");
  expect(warm).not.toContain("图片加载中");
});

test("量到过原始尺寸：再挂载时第一帧就带 width / height 占位（图还没解码，布局也不变）", async () => {
  await loadImage(imageKey("b.png", undefined, base), async () => ({
    blob: new Blob(["x"]),
    name: "b.png",
    sig: "1:1",
  }));
  const view = render(<ImageBlock src="b.png" base={base} />);
  const img = view.container.querySelector("img") as HTMLImageElement;
  expect(img.getAttribute("width")).toBeNull();
  Object.defineProperty(img, "naturalWidth", { value: 1600 });
  Object.defineProperty(img, "naturalHeight", { value: 900 });
  fireEvent.load(img);
  view.unmount();
  const warm = renderToString(<ImageBlock src="b.png" base={base} />);
  expect(warm).toContain('width="1600"');
  expect(warm).toContain('height="900"');
});
