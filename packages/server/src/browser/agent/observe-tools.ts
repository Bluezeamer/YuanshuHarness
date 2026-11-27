// 观察类工具：截图、读控制台。不返回页面内容，因此不带 intent，也不写审计与回放。
// 截图四种形态的差别只在取法与说明文字：视口截图与区域截图的像素坐标能拿去点击（设计稿 §1.10）。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { VIEWPORT } from "../engine/types.js";
import {
  coordArg,
  guarded,
  pageIdArg,
  refArg,
  text,
  UNTRUSTED,
  VIEWPORT_TEXT,
} from "./args.js";
import { renderConsole } from "./console-view.js";
import { pngSize } from "./image-size.js";
import type { Kit } from "./kit.js";

// 截图可以指到任意编号：非交互元素的编号也在快照里，只是机械层去掉了空壳 generic 的。
const REF_SOURCE =
  "element ids come from the most recent snapshot (including non-interactive elements such as images and tables)";
// 只存不给图时的交代：之后用读文件工具读那个附件。
const NO_IMAGE_HINT =
  "The image was not handed to you; to see it, read the file above with the file tools.";

const CONSOLE_LEVELS = ["warn", "error"] as const;
type ConsoleLevel = (typeof CONSOLE_LEVELS)[number];

/** 观察类工具：截图、读控制台。 */
export function registerObserveTools(
  pi: Parameters<ExtensionFactory>[0],
  kit: Kit,
): void {
  const deps = kit.deps;
  const sessionId = kit.sessionId;

  /** 说明文字 + 现有的附件两行 +（没给图时的交代）。 */
  const withAttachment = (
    caption: string,
    marker: string,
    read: boolean,
  ): string =>
    [
      caption,
      `Saved as an attachment: ${marker}`,
      "Read it with the file tools (the address is shown above) or copy it into a working directory with transfer_files.",
      ...(read ? [] : [NO_IMAGE_HINT]),
    ].join("\n");

  pi.registerTool({
    name: "browser_screenshot",
    label: "页面截图",
    description: `Capture the page as an image, in four forms. The default is a viewport screenshot (JPEG of the ${VIEWPORT_TEXT}) without ref, fullPage or a region: use it to locate what the text snapshot cannot express (canvas, self-drawn controls, ids that do not line up). With ref only that element is captured (PNG, ${REF_SOURCE}); use it to keep material such as tables and charts: element bounds are pinned to the DOM, so it can never cut "half an element" or "two elements". With the four viewport coordinates fromX, fromY, toX, toY only that rectangle is captured (PNG): any patch, crossing elements, a part of a large element; the coordinates are the same system as the x, y of browser_click, so take a viewport screenshot first and then frame a region; content outside the viewport has to be scrolled into the viewport first. fullPage true captures the whole page (JPEG), good for material; the full-page image may be scaled down, so use a region or viewport screenshot when details are unclear. Only one of ref, fullPage and a region can be given. read defaults to true (the image comes with the result and is also saved to the attachments of this session); read false only saves the attachment without the image, and you read that file with the file tools afterwards. Only viewport and region screenshots have positions on the image that can be used directly as the x, y of browser_click / browser_move / browser_drag; element and full-page screenshots cannot, they are only for looking at or keeping material.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        ref: {
          type: "string",
          description:
            "Optional: capture only this element (an id from the most recent snapshot, e.g. e12)",
        },
        fullPage: {
          type: "boolean",
          description:
            "true captures the whole page (one of ref, fullPage and a region)",
        },
        fromX: {
          type: "number",
          description: `x of the top-left corner of the region, in viewport coordinates, 0-${VIEWPORT.width - 1}`,
        },
        fromY: {
          type: "number",
          description: `y of the top-left corner of the region, in viewport coordinates, 0-${VIEWPORT.height - 1}`,
        },
        toX: {
          type: "number",
          description: `x of the bottom-right corner of the region, in viewport coordinates, 0-${VIEWPORT.width - 1}`,
        },
        toY: {
          type: "number",
          description: `y of the bottom-right corner of the region, in viewport coordinates, 0-${VIEWPORT.height - 1}`,
        },
        read: {
          type: "boolean",
          description:
            "Default true: the image is handed to the model; false only saves it to the attachments",
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params) {
      const p = params as {
        pageId?: unknown;
        ref?: unknown;
        fullPage?: unknown;
        fromX?: unknown;
        fromY?: unknown;
        toX?: unknown;
        toY?: unknown;
        read?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const ref = p.ref === undefined ? null : refArg(p.ref);
      const fullPage = p.fullPage === true;
      const corners = [p.fromX, p.fromY, p.toX, p.toY];
      const given = corners.filter((c) => c !== undefined).length;
      if (given !== 0 && given !== corners.length)
        throw new Error("A region needs all of fromX, fromY, toX, toY");
      if ([ref !== null, fullPage, given !== 0].filter(Boolean).length > 1)
        throw new Error(
          "Only one of ref, fullPage and a region (fromX/fromY/toX/toY) can be given: give ref to capture an element, fullPage: true to capture the whole page, or the four coordinates to capture a part of the viewport",
        );
      const rect =
        given === 0
          ? null
          : (() => {
              const x1 = coordArg(p.fromX, "x");
              const y1 = coordArg(p.fromY, "y");
              const x2 = coordArg(p.toX, "x");
              const y2 = coordArg(p.toY, "y");
              // 两个角的先后任意：取最小值，宽高含两端像素（单个点是 1×1）。
              return {
                x: Math.min(x1, x2),
                y: Math.min(y1, y2),
                width: Math.abs(x2 - x1) + 1,
                height: Math.abs(y2 - y1) + 1,
              };
            })();
      const read = p.read !== false;
      return guarded(async () => {
        const handle = await deps.registry.use(pageId, sessionId, "observe");
        const title = (await handle.title()) || "(untitled)";
        const page = `${title} ${handle.url()}`;
        const save = (name: string, bytes: Buffer) =>
          deps.saveAsset({ sessionId, name, bytes });
        /** 区域 / 元素 / 整页截图的结果：（给模型的图）+ 说明与附件行。 */
        const result = (
          image: { data: string; mimeType: string } | null,
          caption: string,
          marker: string,
        ) => ({
          content: [
            ...(image === null
              ? []
              : [
                  {
                    type: "image" as const,
                    data: image.data,
                    mimeType: image.mimeType,
                  },
                ]),
            {
              type: "text" as const,
              text: withAttachment(caption, marker, read),
            },
          ],
          details: {},
        });

        if (rect !== null) {
          const bytes = await handle.screenshotRect(rect);
          const original = pngSize(bytes);
          const saved = await save(
            `region-${rect.x}-${rect.y}-${rect.width}x${rect.height}.png`,
            bytes,
          );
          const image = read ? await deps.modelImage(bytes, "image/png") : null;
          const size =
            original === null
              ? ""
              : `, original ${original.width}×${original.height}`;
          // 说明里的两个角用归一后的左上 / 右下：「加上左上角」才是真的偏移。
          const left = `(${rect.x},${rect.y})`;
          const right = `(${rect.x + rect.width - 1},${rect.y + rect.height - 1})`;
          // 交给模型的尺寸与原图不同就声明：缩小过之后偏移量不再直接成立，要按比例换算。
          const w = image?.width ?? original?.width;
          const h = image?.height ?? original?.height;
          const scaled =
            original !== null &&
            w !== undefined &&
            h !== undefined &&
            (w !== original.width || h !== original.height);
          const caption = `Region screenshot: ${page}; crop of viewport coordinates ${left}-${right}${size}${
            scaled
              ? `; the model gets ${w}×${h}, it was scaled down, so scale positions proportionally`
              : `; a position on the image plus ${left} is its viewport coordinate, usable as the x, y of browser_click / browser_move`
          }`;
          return result(image, caption, saved.marker);
        }

        if (ref !== null) {
          const bytes = await handle.screenshotOf(ref);
          const original = pngSize(bytes);
          const saved = await save(`element-${ref}.png`, bytes);
          const image = read ? await deps.modelImage(bytes, "image/png") : null;
          const size =
            original === null
              ? ""
              : `, original ${original.width}×${original.height}`;
          let caption = `Element screenshot ${ref}: ${page}; this is not a viewport screenshot${size}, positions on the image cannot be used for clicking, it is only for looking at or keeping material`;
          // 交给模型的尺寸与原图不同就声明：图被压缩过，位置更不能拿来点。
          if (image !== null && original !== null) {
            const w = image.width ?? original.width;
            const h = image.height ?? original.height;
            if (w !== original.width || h !== original.height)
              caption += `; the model gets ${w}×${h}`;
          }
          return result(image, caption, saved.marker);
        }

        if (fullPage) {
          const shot = await handle.screenshotFull();
          const saved = await save("fullpage.jpg", shot.bytes);
          const image = read
            ? await deps.modelImage(shot.bytes, "image/jpeg")
            : null;
          let caption = `Full-page screenshot: ${page}; this is not a viewport screenshot, original ${shot.width}×${shot.height}, positions on the image cannot be used for clicking`;
          if (shot.fullHeight > shot.height)
            caption += ` (the page is actually ${shot.fullHeight}px tall, only the first ${shot.height}px were captured)`;
          if (image !== null) {
            const w = image.width ?? shot.width;
            const h = image.height ?? shot.height;
            if (w !== shot.width || h !== shot.height)
              caption += `; the model gets ${w}×${h}, details are lost, use ref or a viewport screenshot to inspect them`;
          }
          return result(image, caption, saved.marker);
        }

        // 视口截图绕过图片压缩：坐标契约不该依赖用户可调的省流量选项。
        const bytes = await handle.screenshot();
        const saved = await save("screenshot.jpg", bytes);
        const caption = `Screenshot: ${page}; viewport screenshot, coordinate system: ${VIEWPORT_TEXT}, origin at the top-left corner, pixel positions on the image can be used directly as the x, y of browser_click / browser_move / browser_drag`;
        return {
          content: [
            ...(read
              ? [
                  {
                    type: "image" as const,
                    mimeType: "image/jpeg",
                    data: bytes.toString("base64"),
                  },
                ]
              : []),
            {
              type: "text" as const,
              text: withAttachment(caption, saved.marker, read),
            },
          ],
          details: {},
        };
      });
    },
  });

  pi.registerTool({
    name: "browser_console",
    label: "页面控制台",
    description: `Read the console messages and failed requests of the page (the same buffer the user's console drawer reads). Identical messages are folded into one entry marked ×n; every entry is cut to 500 characters, and beyond the largest few entries the rest is omitted by budget. level takes warn or error and keeps only that level and above (failed requests and uncaught page errors both count as error). When anything was omitted the full text is saved to the attachments of this session and the result gives the path.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        level: {
          type: "string",
          enum: [...CONSOLE_LEVELS],
          description:
            "Optional: warn or error, keeps only that level and above",
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params) {
      const p = params as { pageId?: unknown; level?: unknown };
      const pageId = pageIdArg(p.pageId);
      if (
        p.level !== undefined &&
        (typeof p.level !== "string" ||
          !CONSOLE_LEVELS.includes(p.level as never))
      )
        throw new Error("level must be warn or error");
      const level = p.level as ConsoleLevel | undefined;
      return guarded(async () => {
        // 不碰页面线程：对话框挂着时照常能读。
        const handle = await deps.registry.use(pageId, sessionId, "observe", {
          allowDialog: true,
        });
        const view = renderConsole(handle.console(), {
          evicted: handle.consoleEvicted(),
          ...(level === undefined ? {} : { level }),
          now: Date.now(),
        });
        if (!view.elided) return text(view.text);
        const saved = await deps.saveAsset({
          sessionId,
          name: `console-${pageId}.txt`,
          bytes: Buffer.from(view.full, "utf8"),
        });
        return text(`${view.text}\nFULL LOG: ${saved.marker}`);
      });
    },
  });
}
