import type { ImChatView } from "../../../api/im";
import { Chip, Empty, Menu, SettingRow } from "../../../ui";
import { relTime } from "../../../ui/time";
import { chatSub, shortPeer } from "./model";

const BLOCKED_HINT =
  "平台拒绝了机器人的主动消息：只有对方先发消息后的一段时间内，定时任务结果与其他会话的提示才送得到。";

/** 已配对的聊天：每个聊天绑定一个工作区；改绑与解除配对都在行尾菜单里。 */
export function ChatsSection({
  chats,
  onRebind,
  onUnpair,
}: {
  chats: readonly ImChatView[];
  onRebind: (chat: ImChatView) => void;
  onUnpair: (chat: ImChatView) => void;
}) {
  return (
    <section className="st-block" aria-label="已配对的聊天">
      <header className="st-block-h t-group">
        已配对的聊天
        <span className="t-mono">{chats.length}</span>
      </header>
      {chats.length === 0 ? (
        <Empty
          compact
          title="还没有配对的聊天"
          description="生成配对码，在 IM 里发给机器人。"
        />
      ) : (
        chats.map((chat) => (
          <SettingRow
            key={chat.id}
            className="st-im-row"
            label={
              <>
                聊天 <span className="t-mono">{shortPeer(chat.peerId)}</span>
              </>
            }
            description={chatSub(chat, relTime)}
          >
            <div className="st-im-ctl">
              {chat.proactive === "blocked" && (
                <Chip tone="warn" title={BLOCKED_HINT}>
                  主动消息受限
                </Chip>
              )}
              <Menu
                label={`聊天 ${shortPeer(chat.peerId)} 的操作`}
                items={[
                  {
                    id: "rebind",
                    label: "改绑工作区…",
                    onSelect: () => onRebind(chat),
                  },
                  {
                    id: "unpair",
                    label: "解除配对",
                    tone: "danger",
                    onSelect: () => onUnpair(chat),
                  },
                ]}
              />
            </div>
          </SettingRow>
        ))
      )}
    </section>
  );
}
