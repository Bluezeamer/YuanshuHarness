// 太长的 md 只给源码（见 liveLimit.ts）：工具条上说明原因，取代「渲染 / 源码」的切换。
import { LIVE_MAX } from "./liveLimit";

export function LiveOffHint() {
  return (
    <span
      className="t-aux"
      title={`超过 ${LIVE_MAX / 10_000} 万字：渲染态每次改动都要重排整篇，只提供源码`}
    >
      仅源码（文件较大）
    </span>
  );
}
