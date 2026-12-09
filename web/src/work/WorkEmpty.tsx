// A work page with nothing in its scope: what it is for, the suggested screens (one click adds them),
// Pick screens (the scope editor), and Ask T3 to pick (a message to the page's live thread, which
// answers with set_board_scope).
import { useState } from "react";
import type { Board, Page } from "../../../src/shared/types";
import { api } from "../api";
import { setQuery } from "../router";
import { action, useViewer } from "../state";
import { Button, Checkbox, Icon, cx, plural } from "../ui";
import { thumbUrl } from "../board/shotImage";
import { reloadPages, useBaseBoard, usePageTasks } from "./data";
import { openScope } from "./panels";
import { useSuggestions } from "./ScopeEditor";
import "./work.css";

/** How many suggestions the empty state lists (the scope editor shows them all). */
const SHOWN = 6;

const ASK_TO_PICK =
  "Please set the scope of this work page's board: call the vibeboard tool set_board_scope with the screens (and whole flows) this change touches, " +
  "and one line of reason. board_overview lists the screen and flow ids. Leave out screens the change does not affect.";

export function WorkEmpty({ slug, page }: { slug: string; page: Page; board: Board }) {
  const owner = useViewer()?.role === "owner";
  const base = useBaseBoard(slug, page);
  const suggestions = useSuggestions(slug, page, base.board);
  const { live } = usePageTasks(slug, page);
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<"add" | "ask" | null>(null);
  const [asked, setAsked] = useState(false);
  const byId = new Map((base.board?.screens ?? []).map((s) => [s.id, s]));
  const shown = suggestions.filter((s) => byId.has(s.screenId)).slice(0, SHOWN);
  const picked = shown.filter((s) => !off.has(s.screenId)).map((s) => s.screenId);

  const add = async () => {
    setBusy("add");
    const ok = await action(() => api.setPageScope(slug, page.id, { mode: "add", screens: picked }), { success: `Added ${plural(picked.length, "screen")}`, error: "Couldn't change the scope" });
    setBusy(null);
    if (ok) reloadPages(slug);
  };
  const ask = async () => {
    if (!live) return;
    setBusy("ask");
    const ok = await action(() => api.sayToTask(live.id, ASK_TO_PICK), { error: "Couldn't reach the agent" });
    setBusy(null);
    if (!ok) return;
    setAsked(true);
    setQuery({ panel: "tasks", task: live.number, comment: null }, { replace: false });
  };

  return (
    <div className="work-empty">
      <div className="work-empty__card" role="region" aria-label="Empty scope">
        <span className="work-empty__icon" aria-hidden="true">
          <Icon name="layers" size={20} />
        </span>
        <h2 className="work-empty__title">{owner ? "Pick the screens this change touches" : "No screens on this page yet"}</h2>
        <p className="work-empty__text">
          {owner ? "A work page shows only the part of the board a change is about, each screen before and after." : "The owner hasn't picked the screens this change touches."}
        </p>

        {owner && shown.length > 0 && (
          <section className="work-empty__suggested" aria-label="Suggested screens">
            <h3 className="work-label">
              <Icon name="sparkle" size={13} /> Suggested
            </h3>
            <ul>
              {shown.map((s) => {
                const screen = byId.get(s.screenId)!;
                const on = !off.has(s.screenId);
                return (
                  <li key={s.screenId} className={cx("scope-screen", on && "is-on")}>
                    <Checkbox
                      checked={on}
                      onChange={(v) =>
                        setOff((cur) => {
                          const next = new Set(cur);
                          if (v) next.delete(s.screenId);
                          else next.add(s.screenId);
                          return next;
                        })
                      }
                      className="scope-screen__check"
                      label={
                        <span className="scope-screen__main">
                          <span className={cx("scope-screen__thumb", screen.current && screen.current.width > screen.current.height && "scope-screen__thumb--wide")} aria-hidden="true">
                            {screen.current ? <img src={thumbUrl(screen.current, 52, 2)} alt="" loading="lazy" decoding="async" /> : <Icon name="image" size={12} />}
                          </span>
                          <span className="scope-screen__text">
                            <span className="scope-screen__title">{screen.title}</span>
                            <span className="scope-screen__sub">{s.why}</span>
                          </span>
                        </span>
                      }
                    />
                  </li>
                );
              })}
            </ul>
            <Button size="sm" icon="plus" loading={busy === "add"} disabled={picked.length === 0 || busy !== null} onClick={() => void add()}>
              Add {plural(picked.length, "screen")}
            </Button>
          </section>
        )}

        {owner && (
          <div className="work-empty__actions">
            <Button variant="primary" icon="layers" onClick={openScope}>
              Pick screens
            </Button>
            {live && (
              <Button icon="sparkle" loading={busy === "ask"} disabled={asked || busy !== null} onClick={() => void ask()} title={`Asks thread #${live.number} to call set_board_scope`}>
                {asked ? "Asked T3 to pick" : "Ask T3 to pick"}
              </Button>
            )}
          </div>
        )}
        {owner && asked && <p className="work-empty__hint">The board fills in as soon as the agent sets the scope.</p>}
      </div>
    </div>
  );
}
