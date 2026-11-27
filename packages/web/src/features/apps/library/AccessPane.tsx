import type { AppView } from "../../../api/apps";
import { Button, copyText, InlineNotice, SettingRow, toast } from "../../../ui";
import { CopyIcon, ExternalIcon } from "../../../ui/icons";
import { appAddress, openInNewWindow } from "./open";

// 访问：应用在你浏览器里的地址（Server 所在主机名 + 分给它的转发端口，重启后不变，可以收藏）。
export function AccessPane({ app }: { app: AppView }) {
  const at = appAddress(app);
  return (
    <section className="st-block" aria-label="访问">
      {"blocked" in at ? (
        <InlineNotice tone="warn">{at.blocked}</InlineNotice>
      ) : (
        <SettingRow
          label="地址"
          description="访问这台 Server 用的主机名加转发端口，和控制台用同一个登录；没有公开地址。"
        >
          <span className="ap-url t-mono">{at.url}</span>
          <Button
            size="sm"
            variant="outline"
            icon={<CopyIcon size={12} />}
            onClick={() =>
              void copyText(at.url).then((ok) =>
                toast(ok ? "已复制地址" : "复制没有成功", {
                  tone: ok ? "ok" : "danger",
                }),
              )
            }
          >
            复制
          </Button>
          <Button
            size="sm"
            variant="outline"
            icon={<ExternalIcon size={12} />}
            onClick={() => openInNewWindow(app)}
          >
            在新窗口打开
          </Button>
        </SettingRow>
      )}
      <SettingRow
        label="端口"
        description="取自转发端口段（YUANSHU_FORWARD_PORTS）。从别的机器访问时，防火墙或容器要放行这一段。"
      >
        <span className="t-mono">{app.localPort}</span>
      </SettingRow>
    </section>
  );
}
