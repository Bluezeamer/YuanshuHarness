import type { ImChannelView } from "../../../api/im";
import { Dot, PeekCard } from "../../../ui";
import { relTime } from "../../../ui/time";
import { RailList } from "../frame/RailList";
import { channelState } from "./model";

// 行里放不下的事实：平台、状态、聊天数、创建时间
function peekFacts(c: ImChannelView): [string, string][] {
  const st = channelState(c);
  return [
    ["平台", c.platformLabel],
    ["状态", st.label],
    ["已配对的聊天", `${c.chats.length} 个`],
    ["创建", relTime(c.createdAt)],
  ];
}

/** 左列表：渠道一行一个，右侧是状态点，细节在悬停卡片里。 */
export function ChannelList({
  channels,
  selectedId,
  onSelect,
  onAdd,
}: {
  channels: readonly ImChannelView[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onAdd: () => void;
}) {
  const items = channels.map((c) => {
    const st = channelState(c);
    return {
      id: c.id,
      label: c.name,
      sub: c.platformLabel,
      trail: <Dot tone={st.tone} motion={st.motion} label={st.label} />,
      peek: <PeekCard title={c.name} facts={peekFacts(c)} />,
    };
  });
  return (
    <RailList
      title="渠道"
      total={channels.length}
      sections={items.length > 0 ? [{ key: "all", items }] : []}
      sel={selectedId}
      onSel={onSelect}
      addLabel="新建渠道"
      onAdd={onAdd}
      noneText="还没有渠道"
    />
  );
}
