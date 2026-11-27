// 应用与 ys 的接线（apps.md §4）：ys 的 /apps 只给看登记过的应用，`/apps/<名>/.status.json` 是合成的状态文件；
// agent 经 ys 改了应用里的文件，服务去抖后提交。
import type { YsHooks } from "../env/ys-env.js";
import type { AppService } from "./service.js";

const APP_FILE_PATH = /^\/apps\/([^/]+)\//;

/** 应用服务在池与库之后才建好，所以惰性取。 */
export function ysAppHooks(apps: () => AppService | null): YsHooks {
  return {
    apps: { names: () => apps()?.names() ?? [] },
    appStatus: (name) => {
      const service = apps();
      return service?.has(name) ? service.statusJson(name) : null;
    },
    onChange: (c) => {
      const name = APP_FILE_PATH.exec(c.path)?.[1];
      if (name !== undefined) apps()?.touched(name);
    },
  };
}
