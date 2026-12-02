import { request } from "./http";

/** 动作 id → 组合键串（写法见 app/keys/combo.ts）；只含改过的动作，"" = 取消绑定 */
export type Keybindings = Record<string, string>;

// 与服务端 GET/PUT /api/v1/keybindings 对应：PUT 整份替换，空表 = 全部恢复默认。
export const getKeybindings = (token: string | null) =>
  request<{ bindings: Keybindings }>("GET", "/api/v1/keybindings", token);

export const putKeybindings = (token: string | null, bindings: Keybindings) =>
  request<{ bindings: Keybindings }>("PUT", "/api/v1/keybindings", token, {
    bindings,
  });
