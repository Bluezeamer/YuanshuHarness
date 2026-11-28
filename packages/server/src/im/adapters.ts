// 默认适配器工厂表（设计见 docs/model/im.md §10）：单独一个文件，让 platforms.ts（REST 与界面读的清单）
// 不必 import 平台 SDK。测试给了 options.imAdapters 就整张替换掉它，不会起真连接。

import type { ImAdapterFactories } from "./platforms.js";
import { qqAdapterFactory } from "./qq/adapter.js";

export const DEFAULT_IM_ADAPTERS: ImAdapterFactories = { qq: qqAdapterFactory };
