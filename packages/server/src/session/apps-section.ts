// 「应用」内置段：已登记的内部应用（名字加一句描述）。我们生成的英文说明，用户不可改；没有应用时不写这一段。
// 它是状态映射里 prompt 槽的一段：应用新增、改了描述、被删，文本就变，下一次运行前的比较会用状态通知告诉模型。
// 只列清单；接手哪个就去读它的 APP.md 再改文件，改完调 app_restart，随时读 .status.json 看状态；怎么新建读内置技能 yuanshu-apps。

export const APPS_TAG = "apps";

export function appsSection(apps: Record<string, string>): string | null {
  const names = Object.keys(apps).sort();
  if (names.length === 0) return null;
  return [
    'Internal apps registered on this server (pages and small tools the user opens in a browser). To change one, read its APP.md first (host="ys", path="/apps/<name>/APP.md"), then change its files; app_restart builds, restarts and checks it, and host="ys", path="/apps/<name>/.status.json" shows its state. To make a new one, read the skill yuanshu-apps.',
    ...names.map((n) => `- ${n}: ${apps[n]}`),
  ].join("\n");
}
