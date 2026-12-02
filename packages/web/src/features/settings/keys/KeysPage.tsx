import { FIXED_KEYS } from "../../../app/keys/actions";
import type { Overrides } from "../../../app/keys/keymap";
import { Button, Empty, Kbd, Loading, SettingRow } from "../../../ui";
import { isMac } from "../../../ui/platform";
import { FormPane, Page } from "../frame/layout";
import { useBindDirty } from "../frame/leave";
import { SaveBar } from "../frame/SaveBar";
import { useDraft } from "../frame/useDraft";
import { KeyRow } from "./KeyRow";
import { groupedActions, resetAll } from "./model";
import { useKeybindings } from "./useKeybindings";

/** 快捷键设置：键位存在 Server 上（跨浏览器同步），改动进草稿、保存条保存；固定的按键只读列在最后。 */
export function KeysPage() {
  const { state, retry, save } = useKeybindings();
  if (state.phase === "loading") return <Loading>正在读取快捷键…</Loading>;
  if (state.phase === "error")
    return (
      <Empty
        tone="danger"
        title="读取快捷键失败"
        description={state.message}
        action={<Button onClick={retry}>重试</Button>}
      />
    );
  return <Ready saved={state.saved} save={save} />;
}

function Ready({
  saved,
  save,
}: {
  saved: Overrides;
  save: (draft: Overrides) => Promise<string | null>;
}) {
  const d = useDraft(saved, save);
  useBindDirty({ dirty: d.dirty, save: d.save, discard: d.discard });
  const mac = isMac(navigator.platform);
  const customCount = Object.keys(d.draft).length;
  return (
    <Page>
      <FormPane
        footer={
          <SaveBar
            dirty={d.dirty}
            saving={d.saving}
            onSave={() => void d.save()}
            onDiscard={d.discard}
          />
        }
      >
        <p className="st-kb-note t-aux">
          {
            "点右边的键位，再按下想用的组合键。键位存在 Server 上，换浏览器也是这一份；Ctrl 在 Mac 上对应 Cmd，所以各平台通用。浏览器自己占用的组合（如 Ctrl+W、Ctrl+T）网页收不到，换一个即可。"
          }
        </p>
        {groupedActions().map(({ group, actions }) => (
          <section key={group} className="st-block" aria-label={group}>
            <header className="st-block-h t-group">{group}</header>
            {actions.map((def) => (
              <KeyRow
                key={def.id}
                def={def}
                draft={d.draft}
                setDraft={d.setDraft}
                mac={mac}
              />
            ))}
          </section>
        ))}
        <div className="st-kb-foot">
          <Button
            size="sm"
            variant="ghost"
            disabled={customCount === 0}
            onClick={() => d.setDraft(resetAll())}
          >
            全部恢复默认
          </Button>
        </div>
        <section className="st-block" aria-label="固定的按键">
          <header className="st-block-h t-group">固定的按键</header>
          {FIXED_KEYS.map((k) => (
            <SettingRow key={k.keys} label={k.label}>
              <span className="st-kb-keys">
                {k.keys.split(" / ").map((part) => (
                  <Kbd key={part}>{part}</Kbd>
                ))}
              </span>
            </SettingRow>
          ))}
        </section>
      </FormPane>
    </Page>
  );
}
