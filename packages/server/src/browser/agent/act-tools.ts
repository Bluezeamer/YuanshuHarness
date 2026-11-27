// 动作类工具：点击、输入、按键、移动、滚动、拖拽、后退 / 前进 / 刷新、上传。
// 与 tools.ts 同一层：翻译模型参数 → 页面句柄调用 → 压缩层的快照。
// 逐动作确认只给高敏感站点的 click / type / press / drag；move / scroll / nav 不确认，但都过租约并写审计与回放（设计稿 §1.8）。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { formatSize } from "../../session/attachments.js";
import { hostProperty } from "../../session/host-param.js";
import {
  type PointTarget,
  type ScrollArgs,
  type ScrollPos,
  VIEWPORT,
} from "../engine/types.js";
import { checkUploadTotal, UPLOAD_MAX_TOTAL_BYTES } from "../uploads/limits.js";
import { withNote } from "./approve.js";
import {
  coordArg,
  DOWNLOAD_HINT,
  guarded,
  INTENT_DESCRIPTION,
  intentArg,
  originOf,
  pageIdArg,
  refArg,
  stringArg,
  text,
  UNTRUSTED,
} from "./args.js";
import { cutUrl } from "./download.js";
import type { Kit } from "./kit.js";
import { readUploadSource, UPLOAD_MAX_FILES } from "./upload.js";

const TYPE_MAX = 2000;
// 对话框摘要在确认卡片与审计里最多写这么长（不写 prompt 的输入）。
const DIALOG_SUMMARY_MAX = 60;
const NO_DIALOG =
  "This page has no dialog waiting for an answer right now (it may already have been answered by the user, or auto-cancelled on timeout)";
// 逐键输入每个字符都要发完整的按键事件，慢，所以上限小得多。
const PER_KEY_MAX = 200;
const SCROLL_AMOUNT_MAX = 20000;

const SCROLL_DIRECTIONS = ["up", "down", "left", "right"] as const;
type ScrollDirection = (typeof SCROLL_DIRECTIONS)[number];
const DIRECTION_TEXT: Record<ScrollDirection, string> = {
  up: "向上",
  down: "向下",
  left: "向左",
  right: "向右",
};

const NAV_ACTIONS = ["back", "forward", "reload"] as const;
type NavAction = (typeof NAV_ACTIONS)[number];
const NAV_TEXT: Record<NavAction, string> = {
  back: "后退",
  forward: "前进",
  reload: "刷新",
};
/** 点击的三种目标写法：ref、一对坐标、都不给（点当前鼠标位置）；三击能选中一整段文字，选字不用拖拽。 */
const CLICK_TARGET_USAGE =
  "Click target: give ref (e.g. e12), or x and y (viewport coordinates), or neither (click the current mouse position, move it first with browser_move); giving only x or only y is not allowed";

/** 鼠标动作的位置目标：ref 或一对坐标，二选一必给。 */
function targetArg(p: {
  ref?: unknown;
  x?: unknown;
  y?: unknown;
  names: { ref: string; x: string; y: string };
  usage: string;
}): PointTarget {
  const hasRef = p.ref !== undefined;
  const hasPoint = p.x !== undefined || p.y !== undefined;
  if (hasRef && hasPoint)
    throw new Error(
      `${p.names.ref} and ${p.names.x}, ${p.names.y} are mutually exclusive: ${p.usage}`,
    );
  if (!hasRef && !hasPoint) throw new Error(p.usage);
  if (hasRef) return { ref: refArg(p.ref) };
  if (p.x === undefined || p.y === undefined)
    throw new Error(
      `${p.names.x} and ${p.names.y} must be given together: ${p.usage}`,
    );
  return { x: coordArg(p.x, "x"), y: coordArg(p.y, "y") };
}

/** 目标的一行中文说明：ref 原样，坐标写成 (x,y)。 */
function targetText(target: PointTarget): string {
  return "ref" in target ? target.ref : `(${target.x},${target.y})`;
}

function directionArg(v: unknown): ScrollDirection | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !SCROLL_DIRECTIONS.includes(v as never))
    throw new Error("direction must be one of up, down, left, right");
  return v as ScrollDirection;
}

/** 点击的摘要：给目标时写「点击 e12」，点鼠标当前位置时写「点击当前鼠标位置」。 */
function clickSummary(
  count: 1 | 2 | 3,
  button: "left" | "right",
  target: string | null,
): string {
  const verb = count === 2 ? "双击" : count === 3 ? "三击" : "点击";
  const what = target ?? "当前鼠标位置";
  if (button === "left")
    return target === null ? `${verb}${what}` : `${verb} ${what}`;
  if (count === 1) return `右键点击 ${what}`;
  return `${verb} ${what}（右键）`;
}

/** 点击的 ACTION 行：次数与右键各自带后缀。 */
function clickAction(
  count: 1 | 2 | 3,
  button: "left" | "right",
  where: string,
): string {
  return `click ${where}${count > 1 ? ` ×${count}` : ""}${button === "right" ? " (right button)" : ""}`;
}

/** 滚动后 ACTION 行里的页面位置：变了写前后，没变写当前并注明没动；到底 / 到顶各加一句。 */
function scrollPosText(
  before: ScrollPos,
  after: ScrollPos,
  axis: "x" | "y",
  direction: ScrollDirection | null,
): string {
  const vertical = axis === "y";
  const prev = vertical ? before.y : before.x;
  const cur = vertical ? after.y : after.x;
  const total = vertical ? after.height : after.width;
  const view = vertical ? after.viewHeight : after.viewWidth;
  const atEnd = cur + view >= total - 1;
  const atStart = cur <= 0 && direction === (vertical ? "up" : "left");
  const head =
    prev === cur
      ? `page ${axis} ${cur} of ${total}, did not move`
      : `page ${axis} ${prev} → ${cur} of ${total}`;
  const edge = atEnd
    ? vertical
      ? ", at bottom"
      : ", at right"
    : atStart
      ? vertical
        ? ", at top"
        : ", at left"
      : "";
  return ` (${head}${edge})`;
}

/** 动作类工具：点击、输入、按键、移动、滚动、拖拽、后退 / 前进 / 刷新、上传。 */
export function registerActTools(
  pi: Parameters<ExtensionFactory>[0],
  kit: Kit,
): void {
  const { acted, content, withDownloads, confirmAction } = kit;
  const deps = kit.deps;
  const sessionId = kit.sessionId;

  pi.registerTool({
    name: "browser_click",
    label: "点击页面元素",
    description: `Click an element or a coordinate on the page and return the page content after the click. Clicking a ref scrolls it into view automatically, no need to scroll first. count 2 is a double click (double-click to edit, double-click to open), 3 is a triple click (selects a whole run of text; selecting text needs no dragging). button right opens a context menu, which only matters for menus the site implements itself (the native browser context menu neither renders nor can be read in headless mode). Without a target the current mouse position is clicked (after browser_move).${UNTRUSTED}${DOWNLOAD_HINT}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        ref: { type: "string", description: "element id, e.g. e12" },
        x: {
          type: "number",
          description: `viewport x coordinate, 0-${VIEWPORT.width - 1}`,
        },
        y: {
          type: "number",
          description: `viewport y coordinate, 0-${VIEWPORT.height - 1}`,
        },
        count: {
          type: "integer",
          enum: [1, 2, 3],
          description:
            "number of clicks, default 1; 2 is a double click, 3 is a triple click (selects a whole run of text)",
        },
        button: {
          type: "string",
          enum: ["left", "right"],
          description: "mouse button, default left",
        },
        intent: {
          type: "string",
          maxLength: 500,
          description: INTENT_DESCRIPTION,
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params, signal) {
      const p = params as {
        pageId?: unknown;
        ref?: unknown;
        x?: unknown;
        y?: unknown;
        count?: unknown;
        button?: unknown;
        intent?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const hasRef = p.ref !== undefined;
      const hasPoint = p.x !== undefined || p.y !== undefined;
      if (hasRef && hasPoint)
        throw new Error(
          `ref and x, y are mutually exclusive: ${CLICK_TARGET_USAGE}`,
        );
      const ref = hasRef ? refArg(p.ref) : null;
      let point: { x: number; y: number } | null = null;
      if (hasPoint) {
        if (p.x === undefined || p.y === undefined)
          throw new Error(
            `x and y must be given together: ${CLICK_TARGET_USAGE}`,
          );
        point = { x: coordArg(p.x, "x"), y: coordArg(p.y, "y") };
      }
      const count = (p.count === undefined ? 1 : p.count) as 1 | 2 | 3;
      if (count !== 1 && count !== 2 && count !== 3)
        throw new Error("count must be 1, 2 or 3");
      const button = (p.button === undefined ? "left" : p.button) as
        | "left"
        | "right";
      if (button !== "left" && button !== "right")
        throw new Error("button must be left or right");
      const intent = intentArg(p.intent);
      const opts = { count, button };
      return guarded(async () => {
        const handle = await deps.registry.use(pageId, sessionId, "act");
        // 点当前鼠标位置时，ACTION 行要写出那个位置的坐标：取动作之前的鼠标位置。
        const mouse = ref === null && point === null ? handle.mouse() : null;
        const summary = clickSummary(
          count,
          button,
          ref ?? (point === null ? null : `(${point.x},${point.y})`),
        );
        await confirmAction(handle, "browser_click", summary);
        // 来源页面取动作之前的地址：点击可能把页面带去别处。
        const pageUrl = handle.url();
        const { lines } = await withDownloads(
          pageId,
          () => pageUrl,
          async () => {
            if (ref !== null) await handle.click(ref, opts);
            else await handle.clickAt(point, opts);
          },
        );
        // 鼠标还没移过、页面上没有位置的那条路，引擎已经在 clickAt 里报错了。
        const where =
          ref ??
          (point !== null
            ? `(${point.x},${point.y})`
            : mouse === null
              ? "at mouse"
              : `at mouse (${mouse.x},${mouse.y})`);
        const action = clickAction(count, button, where);
        await acted("browser_click", pageId, summary);
        return text(
          await content({
            pageId,
            handle,
            action,
            notes: lines,
            ...(intent === undefined ? {} : { intent }),
            ...(signal ? { signal } : {}),
          }),
        );
      });
    },
  });

  pi.registerTool({
    name: "browser_type",
    label: "在页面输入",
    description: `Type text into an input and return the page content after typing. By default the text is inserted as one piece (fast); if the page does not react (the button stays disabled, suggestions do not appear — the page depends on key events), retry with perKey: true to type key by key (slow: every character sends a full key event, at most 200 characters). With ref the existing content of the input is replaced (an empty text clears it); to append, click to focus first and then type without ref. With ref the text goes into that input, without it into the currently focused element. When ref points at a native dropdown (<select>, shown as combobox in the snapshot), text is the option to select (matched by label or value; separate multiple options with newlines), not text to type. With submit true, Enter is pressed after typing.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        text: {
          type: "string",
          maxLength: TYPE_MAX,
          description:
            "the text to type (for a dropdown, the option to select)",
        },
        ref: {
          type: "string",
          description:
            "Optional: id of the input, e.g. e12 (may also point at a dropdown)",
        },
        submit: {
          type: "boolean",
          description: "whether to press Enter after typing, default no",
        },
        perKey: {
          type: "boolean",
          description: `type key by key (every character sends a full key event); use it when the page only reacts to key events; at most ${PER_KEY_MAX} characters`,
        },
        intent: {
          type: "string",
          maxLength: 500,
          description: INTENT_DESCRIPTION,
        },
      },
      required: ["pageId", "text"],
    } as never,
    async execute(_id, params, signal) {
      const p = params as {
        pageId?: unknown;
        text?: unknown;
        ref?: unknown;
        submit?: unknown;
        perKey?: unknown;
        intent?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const input = stringArg(p.text, "text", "the text to type");
      const ref = p.ref === undefined ? null : refArg(p.ref);
      const submit = p.submit === true;
      const perKey = p.perKey === true;
      const limit = perKey ? PER_KEY_MAX : TYPE_MAX;
      if (input.length > limit)
        throw new Error(
          perKey
            ? `per-key typing allows at most ${PER_KEY_MAX} characters, now ${input.length}: type it in several parts, or use the default whole-text insert`
            : `text allows at most ${TYPE_MAX} characters, now ${input.length}`,
        );
      const intent = intentArg(p.intent);
      return guarded(async () => {
        const handle = await deps.registry.use(pageId, sessionId, "act");
        const where = ref === null ? "聚焦元素" : ref;
        await confirmAction(
          handle,
          "browser_type",
          `输入 ${input.length} 个字符到 ${where}${perKey ? "（逐键）" : ""}${submit ? "并回车" : ""}`,
        );
        const pageUrl = handle.url();
        const doType = async () =>
          (await handle.type(ref, input, { submit, perKey }))?.selected ?? null;
        // 只有回车提交才可能触发下载（输入本身不会）：不提交就不开下载窗口。
        let lines: string[] = [];
        let selected: string[] | null = null;
        if (submit) {
          const out = await withDownloads(pageId, () => pageUrl, doType);
          lines = out.lines;
          selected = out.value;
        } else selected = await doType();
        // 审计与回放只写长度：输入框里可能是密码。
        await acted(
          "browser_type",
          pageId,
          `${ref === null ? "输入到聚焦元素" : `输入到 ${ref}`}，${input.length} 字${perKey ? "，逐键" : ""}${submit ? "，回车" : ""}`,
        );
        return text(
          await content({
            pageId,
            handle,
            action:
              selected === null
                ? `type ${input.length} chars into ${ref ?? "focused element"}${perKey ? ", per-key" : ""}${submit ? ", Enter" : ""}`
                : `select ${selected.map((s) => `"${s}"`).join(", ")} in ${ref ?? "focused element"}`,
            notes: lines,
            ...(intent === undefined ? {} : { intent }),
            ...(signal ? { signal } : {}),
          }),
        );
      });
    },
  });

  pi.registerTool({
    name: "browser_press",
    label: "按键",
    description: `Press one key on the page, e.g. Enter, Tab, Escape, ArrowDown. Returns the page content after the key press.${UNTRUSTED}${DOWNLOAD_HINT}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        key: {
          type: "string",
          minLength: 1,
          maxLength: 40,
          description: "key name, e.g. Enter",
        },
        intent: {
          type: "string",
          maxLength: 500,
          description: INTENT_DESCRIPTION,
        },
      },
      required: ["pageId", "key"],
    } as never,
    async execute(_id, params, signal) {
      const p = params as {
        pageId?: unknown;
        key?: unknown;
        intent?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const key = stringArg(
        p.key,
        "key",
        "a key name such as Enter, Tab, Escape, ArrowDown",
      );
      if (key === "") throw new Error("key must not be empty");
      const intent = intentArg(p.intent);
      return guarded(async () => {
        const handle = await deps.registry.use(pageId, sessionId, "act");
        await confirmAction(handle, "browser_press", `按键 ${key}`);
        const pageUrl = handle.url();
        const { lines } = await withDownloads(
          pageId,
          () => pageUrl,
          () => handle.press(key),
        );
        await acted("browser_press", pageId, `按键 ${key}`);
        return text(
          await content({
            pageId,
            handle,
            action: `press ${key}`,
            notes: lines,
            ...(intent === undefined ? {} : { intent }),
            ...(signal ? { signal } : {}),
          }),
        );
      });
    },
  });

  pi.registerTool({
    name: "browser_dialog",
    label: "回答页面对话框",
    description: `When the page shows an alert / confirm / prompt / beforeunload dialog, the page is suspended by it: snapshots, screenshots and clicks all wait forever, and other tools refuse and tell you to answer it first. Answer it with this tool: accept true is OK (confirm's OK, prompt's accept), false is cancel; for prompt give the input in text (without it the dialog's own default value is used). The user can answer in the UI as well, whichever comes first wins. If nobody answers, it is auto-cancelled after 120 seconds.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        accept: {
          type: "boolean",
          description: "true is OK, false is cancel",
        },
        text: {
          type: "string",
          maxLength: TYPE_MAX,
          description:
            "Optional: the prompt input; without it the dialog's default value is used",
        },
        intent: {
          type: "string",
          maxLength: 500,
          description: INTENT_DESCRIPTION,
        },
      },
      required: ["pageId", "accept"],
    } as never,
    async execute(_id, params, signal) {
      const p = params as {
        pageId?: unknown;
        accept?: unknown;
        text?: unknown;
        intent?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      if (typeof p.accept !== "boolean")
        throw new Error("accept must be true (OK) or false (cancel)");
      const accept = p.accept;
      const input =
        p.text === undefined
          ? undefined
          : stringArg(p.text, "text", "the text to type into the prompt");
      if (input !== undefined && input.length > TYPE_MAX)
        throw new Error(
          `text allows at most ${TYPE_MAX} characters, now ${input.length}`,
        );
      const intent = intentArg(p.intent);
      return guarded(async () => {
        const handle = await deps.registry.use(pageId, sessionId, "act", {
          allowDialog: true,
        });
        const dialog = handle.dialog();
        if (dialog === null) throw new Error(NO_DIALOG);
        const summary = `${accept ? "确定" : "取消"}对话框「${dialog.message.slice(0, DIALOG_SUMMARY_MAX)}」`;
        await confirmAction(handle, "browser_dialog", summary);
        if (!(await handle.answerDialog(accept, input)))
          throw new Error(NO_DIALOG);
        await acted("browser_dialog", pageId, summary);
        const action = `${accept ? "accept" : "dismiss"} ${dialog.type} dialog`;
        return text(
          await content({
            pageId,
            handle,
            action,
            ...(intent === undefined ? {} : { intent }),
            ...(signal ? { signal } : {}),
          }),
        );
      });
    },
  });

  pi.registerTool({
    name: "browser_move",
    label: "移动鼠标",
    description: `Move the mouse onto an element or a coordinate of the page and return the page content. Menus and buttons that only appear on hover can only be reached this way; after moving you can click the current position with browser_click without a target. The position of a ref is looked up now, and anything outside the viewport is scrolled into view first. The mouse position is cleared after a full page navigation.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        ref: { type: "string", description: "element id, e.g. e12" },
        x: {
          type: "number",
          description: `viewport x coordinate, 0-${VIEWPORT.width - 1}`,
        },
        y: {
          type: "number",
          description: `viewport y coordinate, 0-${VIEWPORT.height - 1}`,
        },
        intent: {
          type: "string",
          maxLength: 500,
          description: INTENT_DESCRIPTION,
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params, signal) {
      const p = params as {
        pageId?: unknown;
        ref?: unknown;
        x?: unknown;
        y?: unknown;
        intent?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const target = targetArg({
        ref: p.ref,
        x: p.x,
        y: p.y,
        names: { ref: "ref", x: "x", y: "y" },
        usage:
          "Moving the mouse needs one target: give ref (e.g. e12), or x and y (viewport coordinates)",
      });
      const intent = intentArg(p.intent);
      return guarded(async () => {
        // 不逐动作确认，但仍过租约：用户正在操作的页面不能被 agent 动。
        const handle = await deps.registry.use(pageId, sessionId, "act");
        await handle.move(target);
        const summary = `移动鼠标到 ${targetText(target)}`;
        await acted("browser_move", pageId, summary);
        return text(
          await content({
            pageId,
            handle,
            action: `move to ${targetText(target)}`,
            ...(intent === undefined ? {} : { intent }),
            ...(signal ? { signal } : {}),
          }),
        );
      });
    },
  });

  pi.registerTool({
    name: "browser_scroll",
    label: "滚动页面",
    description: `Scroll the page and return the page content after scrolling. Reading a page needs no scrolling (the snapshot already covers the whole page); scrolling is only for triggering lazy / paged loading (infinite scroll), scrolling an inner container of the page, and positioning before a screenshot; use browser_press for PgUp / PgDn, and clicking an element needs no scrolling either. Two usages: to scrolls an element into the viewport; direction scrolls one way, amount is in pixels (default one screen), and ref or x, y picks the element / coordinate to scroll at (default the center of the viewport). When triggering loading, note: 1) after scrolling it waits for the page content to change (new elements appear, newly issued requests finish), at most about 2.5 seconds, so newly loaded content is usually in this same result; when there is nothing to load it only waits a bit less than 1 second. NO CHANGES in the result mostly means there really is no more content, but sites that respond slower than 2.5 seconds or fire requests long after the scroll are missed — scroll again if unsure; only when two scrolls in a row add nothing and the total page height in the ACTION line (of N) stops growing is the end reached. 2) One scroll triggers at most one batch of loading; to load more, keep scrolling with the default one-screen step; scrolling thousands of pixels at once does not help, and some sites (Zhihu was measured) then do not trigger loading at all. 3) If the element you need is already in the snapshot, just scroll to it with to instead of paging down step by step.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        to: {
          type: "string",
          description: "scroll this element into the viewport, e.g. e12",
        },
        direction: {
          type: "string",
          enum: [...SCROLL_DIRECTIONS],
          description: "scroll direction",
        },
        amount: {
          type: "integer",
          minimum: 1,
          maximum: SCROLL_AMOUNT_MAX,
          description:
            "scroll distance in pixels, default one screen; to trigger loading keep scrolling with the default value instead of one long jump",
        },
        ref: {
          type: "string",
          description:
            "Optional: scroll at this element (an inner container of the page), default the center of the viewport",
        },
        x: {
          type: "number",
          description: `Optional: scroll at this viewport x coordinate, 0-${VIEWPORT.width - 1}`,
        },
        y: {
          type: "number",
          description: `Optional: scroll at this viewport y coordinate, 0-${VIEWPORT.height - 1}`,
        },
        intent: {
          type: "string",
          maxLength: 500,
          description: INTENT_DESCRIPTION,
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params, signal) {
      const p = params as {
        pageId?: unknown;
        to?: unknown;
        direction?: unknown;
        amount?: unknown;
        ref?: unknown;
        x?: unknown;
        y?: unknown;
        intent?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const to = p.to === undefined ? null : refArg(p.to);
      const direction = directionArg(p.direction);
      if ((to === null) === (direction === undefined))
        throw new Error(
          "Give exactly one of to and direction: to scrolls to an element, direction scrolls one way",
        );
      if (
        to !== null &&
        (p.amount !== undefined ||
          p.ref !== undefined ||
          p.x !== undefined ||
          p.y !== undefined)
      )
        throw new Error(
          "amount, ref, x and y can only be given together with direction",
        );
      let amount: number | undefined;
      if (p.amount !== undefined) {
        const v = p.amount;
        if (
          typeof v !== "number" ||
          !Number.isInteger(v) ||
          v < 1 ||
          v > SCROLL_AMOUNT_MAX
        )
          throw new Error(
            `amount must be an integer between 1 and ${SCROLL_AMOUNT_MAX} (pixels)`,
          );
        amount = v;
      }
      let at: PointTarget | undefined;
      if (p.ref !== undefined || p.x !== undefined || p.y !== undefined)
        at = targetArg({
          ref: p.ref,
          x: p.x,
          y: p.y,
          names: { ref: "ref", x: "x", y: "y" },
          usage:
            "The scroll position: give ref, or x and y (viewport coordinates); without them it scrolls at the center of the viewport",
        });
      const intent = intentArg(p.intent);
      const args: ScrollArgs =
        to !== null
          ? { to }
          : {
              direction: direction as ScrollDirection,
              ...(amount === undefined ? {} : { amount }),
              ...(at === undefined ? {} : { at }),
            };
      return guarded(async () => {
        // 不逐动作确认（滚动基本不改状态），但仍过租约并写审计与回放。
        const handle = await deps.registry.use(pageId, sessionId, "act");
        const { before, after } = await handle.scroll(args);
        const where = at === undefined ? "" : `（在 ${targetText(at)} 处）`;
        const summary =
          to !== null
            ? `滚动到 ${to}`
            : amount === undefined
              ? `${DIRECTION_TEXT[direction as ScrollDirection]}滚动一屏`
              : `${DIRECTION_TEXT[direction as ScrollDirection]}滚动 ${amount} 像素`;
        await acted(
          "browser_scroll",
          pageId,
          to !== null ? summary : `${summary}${where}`,
        );
        // 滚动后页面内容（元素树 / 文字）常常没变，所以位置作为事实写进 ACTION 行，否则 agent 会以为没滚。
        const axis = direction === "left" || direction === "right" ? "x" : "y";
        const action =
          (to !== null
            ? `scroll to ${to}`
            : `scroll ${direction} ${amount === undefined ? "one screen" : `${amount}px`}${at === undefined ? "" : ` at ${targetText(at)}`}`) +
          scrollPosText(before, after, axis, direction ?? null);
        return text(
          await content({
            pageId,
            handle,
            action,
            ...(intent === undefined ? {} : { intent }),
            ...(signal ? { signal } : {}),
          }),
        );
      });
    },
  });

  pi.registerTool({
    name: "browser_drag",
    label: "拖拽",
    description: `Press, move and release with real mouse events from one place to another (native drag and drop as well as sliders work), returning the page content after dragging. Give ref or x, y (viewport coordinates) at each end; the position of a ref is looked up now, and coordinates must be inside the viewport. Selecting text needs no dragging, use browser_click with count: 3. Drag captcha checks often inspect the path, so success is not guaranteed; on such pages ask the user to take over with browser_handoff.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        fromRef: { type: "string", description: "start element id, e.g. e5" },
        fromX: {
          type: "number",
          description: `start viewport x coordinate, 0-${VIEWPORT.width - 1}`,
        },
        fromY: {
          type: "number",
          description: `start viewport y coordinate, 0-${VIEWPORT.height - 1}`,
        },
        toRef: { type: "string", description: "end element id, e.g. e9" },
        toX: {
          type: "number",
          description: `end viewport x coordinate, 0-${VIEWPORT.width - 1}`,
        },
        toY: {
          type: "number",
          description: `end viewport y coordinate, 0-${VIEWPORT.height - 1}`,
        },
        intent: {
          type: "string",
          maxLength: 500,
          description: INTENT_DESCRIPTION,
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params, signal) {
      const p = params as {
        pageId?: unknown;
        fromRef?: unknown;
        fromX?: unknown;
        fromY?: unknown;
        toRef?: unknown;
        toX?: unknown;
        toY?: unknown;
        intent?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const from = targetArg({
        ref: p.fromRef,
        x: p.fromX,
        y: p.fromY,
        names: { ref: "fromRef", x: "fromX", y: "fromY" },
        usage:
          "For the start give fromRef (e.g. e5), or fromX and fromY (viewport coordinates)",
      });
      const to = targetArg({
        ref: p.toRef,
        x: p.toX,
        y: p.toY,
        names: { ref: "toRef", x: "toX", y: "toY" },
        usage:
          "For the end give toRef (e.g. e9), or toX and toY (viewport coordinates)",
      });
      const intent = intentArg(p.intent);
      const summary = `拖拽 ${targetText(from)} → ${targetText(to)}`;
      return guarded(async () => {
        const handle = await deps.registry.use(pageId, sessionId, "act");
        await confirmAction(handle, "browser_drag", summary);
        await handle.drag(from, to);
        await acted("browser_drag", pageId, summary);
        return text(
          await content({
            pageId,
            handle,
            action: `drag ${targetText(from)} to ${targetText(to)}`,
            ...(intent === undefined ? {} : { intent }),
            ...(signal ? { signal } : {}),
          }),
        );
      });
    },
  });

  pi.registerTool({
    name: "browser_nav",
    label: "页面后退 / 前进 / 刷新",
    description: `Go back, go forward or reload the current page and return the page content. Back and forward usually change the address, so the page is re-read; a reload is compared with the state before. Errors when there is no previous / next page.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        action: {
          type: "string",
          enum: [...NAV_ACTIONS],
          description: "back goes back, forward goes forward, reload refreshes",
        },
        intent: {
          type: "string",
          maxLength: 500,
          description: INTENT_DESCRIPTION,
        },
      },
      required: ["pageId", "action"],
    } as never,
    async execute(_id, params, signal) {
      const p = params as {
        pageId?: unknown;
        action?: unknown;
        intent?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const action = p.action;
      if (typeof action !== "string" || !NAV_ACTIONS.includes(action as never))
        throw new Error("action must be back, forward or reload");
      const intent = intentArg(p.intent);
      return guarded(async () => {
        // 不逐动作确认，但仍过租约并写审计与回放。
        const handle = await deps.registry.use(pageId, sessionId, "act");
        if (action === "back") {
          if (!(await handle.back()))
            throw new Error(
              "There is no previous page, going back had no effect",
            );
        } else if (action === "forward") {
          if (!(await handle.forward()))
            throw new Error(
              "There is no next page, going forward had no effect",
            );
        } else await handle.reload();
        await acted("browser_nav", pageId, NAV_TEXT[action as NavAction]);
        return text(
          await content({
            pageId,
            handle,
            action,
            ...(intent === undefined ? {} : { intent }),
            ...(signal ? { signal } : {}),
          }),
        );
      });
    },
  });

  pi.registerTool({
    name: "browser_upload",
    label: "上传文件到页面",
    description: `Upload local files through an upload entry of the page: ref is the element number of the entry (a file picker button, or <input type=file>). Each entry in files is a path, relative to the base set by host or absolute; host names the machine (or the host:directory) all of them are on — run list_directories to see the hosts and directories of this session. Every file must stay inside its registered directory after resolving symlinks, and must not be a secret or credential file; copy files from elsewhere in first with transfer_files. All files together must stay under 50 MB (what the browser accepts at once). Every upload asks the user for approval, and the card shows the files and the target site.${UNTRUSTED}`,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        ref: {
          type: "string",
          description: "element id of the upload entry, e.g. e12",
        },
        files: {
          type: "array",
          minItems: 1,
          maxItems: UPLOAD_MAX_FILES,
          description: `Paths to upload, 1–${UPLOAD_MAX_FILES}, 50 MB in total at most`,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
          },
        },
        host: hostProperty(),
        intent: {
          type: "string",
          maxLength: 500,
          description: INTENT_DESCRIPTION,
        },
      },
      required: ["pageId", "ref", "files"],
    } as never,
    async execute(_id, params, signal) {
      const p = params as {
        pageId?: unknown;
        ref?: unknown;
        files?: unknown;
        host?: unknown;
        intent?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const ref = refArg(p.ref);
      const raw = p.files;
      if (!Array.isArray(raw) || raw.length === 0)
        throw new Error(
          `files needs at least one file, at most ${UPLOAD_MAX_FILES}`,
        );
      if (raw.length > UPLOAD_MAX_FILES)
        throw new Error(
          `At most ${UPLOAD_MAX_FILES} files can be uploaded at once, now ${raw.length} were given`,
        );
      const files = raw.map((it) => {
        if (typeof it !== "string" || it === "")
          throw new Error(
            "Every files item must be a non-empty path: relative to base, or absolute",
          );
        return it;
      });
      const host = typeof p.host === "string" ? p.host : undefined;
      const intent = intentArg(p.intent);
      return guarded(async () => {
        const handle = await deps.registry.use(pageId, sessionId, "act");
        // 任何一个文件违反硬边界就整体报错：一个字都不传、也不弹卡片。
        const sources = await Promise.all(
          files.map((f) => deps.resolveUpload(host, f)),
        );
        // 合计超限也在这里挡：做不到的请求不去烦用户。
        checkUploadTotal(sources);
        const pageUrl = handle.url();
        const verdict = await deps.approveUpload({
          origin: originOf(pageUrl),
          pageUrl: cutUrl(pageUrl),
          files: sources.map((s) => ({
            name: s.name,
            sizeText: formatSize(s.size),
            display: s.display,
          })),
        });
        if (!verdict.allowed)
          return text(
            withNote(
              "The user did not approve the upload; cancelled.",
              verdict.note,
            ),
          );
        // 内容读进内存交给浏览器：交路径再删源文件的话，页面真正读时就读不到了。
        const limit = Math.min(deps.fileMaxBytes(), UPLOAD_MAX_TOTAL_BYTES);
        const payloads: { name: string; buffer: Buffer }[] = [];
        for (const src of sources)
          payloads.push({
            name: src.name,
            buffer: await readUploadSource(src, limit),
          });
        // stat 之后文件可能变大：整体再核一次。
        checkUploadTotal(payloads.map((p) => ({ size: p.buffer.length })));
        await handle.upload(ref, payloads);
        const names = sources.map((s) => s.name);
        await acted(
          "browser_upload",
          pageId,
          `上传 ${names.join("、")} 到 ${ref}`,
        );
        const uploaded = sources
          .map((s) => `${s.name} (${formatSize(s.size)})`)
          .join(", ");
        return text(
          await content({
            pageId,
            handle,
            action: `upload ${sources.length} files to ${ref}`,
            notes: [`UPLOADED: ${uploaded}`],
            ...(intent === undefined ? {} : { intent }),
            ...(signal ? { signal } : {}),
          }),
        );
      });
    },
  });
}
