// 接管（browser_handoff）与展示（browser_show）：两个找用户的工具。
// handoff 的方向由页面此刻的操作者定：agent 的页面请用户接管，用户的页面请求使用它（用户点「交给 agent」才切操作权）；
// show 不阻塞、不改操作权，只让在线的界面弹一条提示。
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  guarded,
  INTENT_DESCRIPTION,
  intentArg,
  pageIdArg,
  stringArg,
  text,
} from "./args.js";
import {
  askHandoff,
  type HandoffDirection,
  type HandoffOutcome,
} from "./handoff.js";
import type { Kit } from "./kit.js";

// 页面交回 agent 之后，回给模型的那一行 ACTION 说明。
const HANDOFF_ACTION = {
  operate: "handoff: user finished and returned the page",
  claim: "handoff: user handed the page to the agent",
} as const;

// browser_show 的 note 上限：一句说明，不是正文。
const NOTE_MAX = 300;

/** 接管与展示：browser_handoff、browser_show。 */
export function registerHandoffTools(
  pi: Parameters<ExtensionFactory>[0],
  kit: Kit,
): void {
  const deps = kit.deps;
  const sessionId = kit.sessionId;
  const { acted, content } = kit;

  const handoffText = async (
    outcome: HandoffOutcome,
    pageId: string,
    direction: HandoffDirection,
    intent: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<string> => {
    if (outcome.kind === "done") {
      // 交还：只有用户点「我已操作完成」（claim 方向是「交给 agent」）才把操作权给回 agent，epoch 由注册表加一。
      // 基线不作废：用户手动操作造成的变化会出现在这次的 diff 里（登录之后地址变了就自然走完整路径）。
      deps.registry.control(pageId, "agent");
      await acted(
        "browser_handoff",
        pageId,
        direction === "claim"
          ? "用户把页面交给了 agent"
          : "用户接管完成，页面已交还 agent",
      );
      // 等用户期间页面可能被休眠或随浏览器崩了，等待前的句柄不能再用：重新取（休眠的会唤醒）。
      // 用户交还时界面上可能还挂着对话框：不拦。
      const fresh = await deps.registry.use(pageId, sessionId, "observe", {
        allowDialog: true,
      });
      const out = await content({
        pageId,
        handle: fresh,
        action: HANDOFF_ACTION[direction],
        ...(intent === undefined ? {} : { intent }),
        ...(signal === undefined ? {} : { signal }),
      });
      // 用户顺带写的话接在页面内容之后，别让模型漏看。
      return outcome.note === undefined
        ? out
        : `${out}\nUser added: ${outcome.note}`;
    }
    if (outcome.kind === "refused") {
      if (direction === "claim")
        return outcome.reason.trim() === ""
          ? "The user refused the request to use this page"
          : `The user refused the request to use this page: ${outcome.reason}`;
      return outcome.reason.trim() === ""
        ? "The user refused the handoff request."
        : `The user refused the handoff request: ${outcome.reason}`;
    }
    return outcome.kind === "timeout"
      ? "The user did not respond"
      : "Cancelled";
  };

  pi.registerTool({
    name: "browser_handoff",
    label: "请用户接管页面",
    description:
      'This page has two uses. If the page is yours (the agent controls it): ask the user to take over, and it is returned once the actions you need (signing in, passing a human check) are done. If the user is controlling the page right now: this is a request to use it, and it is handed to you only after the user clicks "hand to agent" (you cannot take it yourself). Blocks until the user answers by default; to do something else meanwhile, put it in the background with job_start. When you get the page, its content is attached (compared with the state before the handoff, so manual changes by the user show up in it; if the address changed after signing in the page is re-read). If the user refuses, times out or cancels, you are told as it is.',
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        reason: {
          type: "string",
          minLength: 1,
          maxLength: 2000,
          description:
            'Why the user needs to take over / why you need this page, e.g. "needs sign-in"',
        },
        intent: {
          type: "string",
          maxLength: 500,
          description: INTENT_DESCRIPTION,
        },
      },
      required: ["pageId", "reason"],
    } as never,
    async execute(_id, params, signal) {
      const p = params as {
        pageId?: unknown;
        reason?: unknown;
        intent?: unknown;
      };
      const pageId = pageIdArg(p.pageId);
      const reason = stringArg(
        p.reason,
        "reason",
        'State why the user needs to take over, e.g. "needs sign-in"',
      );
      const intent = intentArg(p.intent);
      return guarded(async () => {
        // 用户接管时本来就要面对对话框：不拦。
        const handle = await deps.registry.use(pageId, sessionId, "observe", {
          allowDialog: true,
        });
        const pageTitle = await handle.title();
        const url = handle.url();
        // 聊天里的提问卡片与页面上的横幅谁先答谁生效；另一边随之撤销。
        // 等答复期间不能被休眠；任何结果（包括提问本身出错）都要复位。
        const wait = deps.registry.beginHandoff(pageId, reason);
        const asking = new AbortController();
        let outcome: HandoffOutcome;
        // 方向按开始时的操作者定：用户正在操作这个页面 = 请求使用它。
        const direction =
          deps.registry.get(pageId)?.controller === "user"
            ? "claim"
            : "operate";
        try {
          outcome = await Promise.race([
            askHandoff(
              deps.ask,
              { pageTitle, url, reason, direction },
              asking.signal,
            ),
            wait.answered,
          ]);
        } finally {
          asking.abort();
          wait.end();
        }
        return text(
          await handoffText(outcome, pageId, direction, intent, signal),
        );
      });
    },
  });

  pi.registerTool({
    name: "browser_show",
    label: "展示页面给用户",
    description:
      'Show a page to the user without blocking: use it when the work is done and you want the user to see it directly and give feedback; it shows only the one page you want the user to see. The call returns immediately, does not change who controls the page, and returns no page content; online UIs in this workspace get a hint and only switch over when the user clicks "view", and you are not told whether the user looked. To wait for user feedback use ask_user.',
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", minLength: 1 },
        note: {
          type: "string",
          maxLength: NOTE_MAX,
          description: `Optional: a one-line note for the user (at most ${NOTE_MAX} characters)`,
        },
      },
      required: ["pageId"],
    } as never,
    async execute(_id, params) {
      const p = params as { pageId?: unknown; note?: unknown };
      const pageId = pageIdArg(p.pageId);
      const note =
        p.note === undefined
          ? ""
          : stringArg(p.note, "note", "note is an optional one-line note");
      return guarded(async () => {
        // 不 registry.use：展示不该唤醒休眠页，也不要求租约。
        const view = deps.registry.get(pageId);
        if (!view || view.workspaceKey !== deps.workspaceKey())
          throw new Error(
            `Page ${pageId} does not exist or is not in this workspace`,
          );
        const delivered = deps.show({
          pageId,
          title: view.title,
          url: view.url,
          note,
        });
        // 展示不改页面，所以不调 acted（它还会记一步回放画面）；用户点「查看」就是确认。
        deps.audit?.({
          tool: "browser_show",
          pageId,
          summary: `展示页面给用户${note === "" ? "" : `：${note}`}`,
        });
        return text(
          delivered > 0
            ? `Sent the show hint to ${delivered} online UIs; the user only switches to this page after clicking "view", and you are not told whether the user looked. Use ask_user if you need user feedback.`
            : "There is no online UI, so the hint was not delivered and the user cannot see this page right now.",
        );
      });
    },
  });
}
