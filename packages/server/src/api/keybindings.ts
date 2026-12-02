import type { FastifyInstance } from "fastify";
import { isObject } from "../lib/validate.js";
import { isKeybindings, type KeybindingsStore } from "../store/keybindings.js";
import { bad } from "./lib/reply.js";

// 快捷键的自定义键位：整份读、整份替换（只含改过的动作，空表 = 全部恢复默认）。
export function keybindingsApi(
  app: FastifyInstance,
  opts: { keybindings: KeybindingsStore },
): void {
  const { keybindings } = opts;

  app.get("/api/v1/keybindings", async () => ({
    bindings: keybindings.get(),
  }));

  app.put("/api/v1/keybindings", async (req, reply) => {
    const b = isObject(req.body) ? req.body : {};
    if (!isKeybindings(b.bindings)) return bad(reply, "invalid_keybindings");
    keybindings.set(b.bindings);
    return { bindings: keybindings.get() };
  });
}
