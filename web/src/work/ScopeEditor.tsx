// Edit scope: which screens a work page shows, picked from the base explore board's sections, lanes
// and screens. Ticking a lane takes the whole flow (later screens of it too); a single screen is just
// that screen. Suggested: what the page's tasks and comments point at (scope.ts).
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Board, BoardLane, BoardScreen, BoardSection, Page } from "../../../src/shared/types";
import { api } from "../api";
import { action, useComments, useGit, useViewer } from "../state";
import { Button, Checkbox, Dialog, EmptyState, ErrorState, Icon, Skeleton, TextField, cx, plural } from "../ui";
import { thumbUrl } from "../board/shotImage";
import { reloadPages, useBaseBoard, usePageTasks } from "./data";
import { draftOf, laneState, looseScreens, sameDraft, scopedScreens, sectionState, suggestScreens, toggleLane, toggleScreen, toggleSection, type ScopeDraft, type Suggestion } from "./scope";
import "./work.css";

export interface ScopeEditorProps {
  slug: string;
  page: Page;
  open: boolean;
  onClose: () => void;
}

export function ScopeEditor({ slug, page, open, onClose }: ScopeEditorProps) {
  const base = useBaseBoard(slug, page);
  const suggestions = useSuggestions(slug, page, base.board);
  const [draft, setDraft] = useState<ScopeDraft>(() => draftOf(page.scope));
  const [reason, setReason] = useState(page.scope.reason ?? "");
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);

  // Each opening starts from the saved scope.
  useEffect(() => {
    if (!open) return;
    setDraft(draftOf(page.scope));
    setReason(page.scope.reason ?? "");
    setQuery("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const board = base.board;
  const count = board ? scopedScreens(board, draft).size : 0;
  const dirty = !sameDraft(draft, draftOf(page.scope)) || reason.trim() !== (page.scope.reason ?? "");

  const save = async () => {
    if (!board) return;
    // Ids the base board no longer has (a removed flow or screen) can't be saved: the server names them.
    const screens = new Set(board.screens.map((s) => s.id));
    const flows = new Set(board.sections.flatMap((s) => s.lanes.map((l) => l.flow.id)));
    setSaving(true);
    const saved = await action(
      () =>
        api.setPageScope(slug, page.id, {
          mode: "set",
          screens: [...draft.screens].filter((id) => screens.has(id)),
          flows: [...draft.flows].filter((id) => flows.has(id)),
          reason: reason.trim() || null,
        }),
      { success: "Scope saved", error: "Couldn't save the scope" },
    );
    setSaving(false);
    if (!saved) return;
    reloadPages(slug);
    onClose();
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      dismissible={!saving}
      size="xl"
      icon="layers"
      title="Edit scope"
      description="The screens this page shows, before and after. A ticked lane keeps its whole flow, including screens it gains later."
      className="scope-dialog"
      footer={
        <>
          <span className="scope-dialog__count">
            {plural(count, "screen")}
            {draft.flows.size > 0 && <> · {plural(draft.flows.size, "whole flow")}</>}
          </span>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" icon="check" loading={saving} disabled={!board || !dirty} onClick={() => void save()} data-autofocus>
            Save scope
          </Button>
        </>
      }
    >
      {!board ? (
        base.error ? (
          <ErrorState title="Couldn't load the base board" error={base.error} onRetry={base.reload} size="compact" />
        ) : (
          <div className="scope" aria-busy="true">
            <Skeleton height={32} radius={9} />
            <Skeleton height={160} radius={12} />
            <Skeleton height={220} radius={12} />
          </div>
        )
      ) : (
        <div className="scope">
          <div className="scope__top">
            <TextField label="Search" hideLabel icon="search" size="sm" placeholder="Search screens, flows, routes" value={query} onChange={(e) => setQuery(e.target.value)} className="scope__search" />
            <TextField label="Why these screens" hideLabel size="sm" placeholder="Why these screens (optional)" value={reason} onChange={(e) => setReason(e.target.value)} className="scope__reason" />
          </div>
          {!query && suggestions.length > 0 && <Suggested board={board} draft={draft} suggestions={suggestions} onChange={setDraft} />}
          <Tree board={board} draft={draft} query={query.trim().toLowerCase()} onChange={setDraft} />
        </div>
      )}
    </Dialog>
  );
}

/** The page's suggestions (owner: its tasks, their comments, and the main checkout's changes when the page is on that branch). */
export function useSuggestions(slug: string, page: Page, board: Board | null): Suggestion[] {
  const owner = useViewer()?.role === "owner";
  const { tasks } = usePageTasks(slug, page);
  const comments = useComments(slug).data;
  const git = useGit(owner ? slug : null).data;
  return useMemo(() => {
    if (!board) return [];
    const onBranch = !!page.branch && git?.state.branch === page.branch;
    return suggestScreens(board, tasks, comments ?? [], onBranch ? (git?.branch?.affectedScreens ?? []) : []);
  }, [board, tasks, comments, git, page.branch]);
}

function Suggested({ board, draft, suggestions, onChange }: { board: Board; draft: ScopeDraft; suggestions: Suggestion[]; onChange: (d: ScopeDraft) => void }) {
  const byId = new Map(board.screens.map((s) => [s.id, s]));
  const on = scopedScreens(board, draft);
  const missing = suggestions.filter((s) => !on.has(s.screenId));
  return (
    <section className="scope__group scope__group--suggested" aria-label="Suggested">
      <header className="scope__group-head">
        <h4 className="work-label">
          <Icon name="sparkle" size={13} /> Suggested
        </h4>
        {missing.length > 0 && (
          <Button size="sm" variant="ghost" icon="plus" onClick={() => onChange(missing.reduce((d, s) => toggleScreen(board, d, s.screenId, true), draft))}>
            Add all {missing.length}
          </Button>
        )}
      </header>
      <ul className="scope__screens">
        {suggestions.map((s) => {
          const screen = byId.get(s.screenId);
          return screen ? <ScreenRow key={s.screenId} screen={screen} checked={on.has(s.screenId)} hint={s.why} onChange={(v) => onChange(toggleScreen(board, draft, s.screenId, v))} /> : null;
        })}
      </ul>
    </section>
  );
}

function matches(q: string, ...texts: (string | null | undefined)[]): boolean {
  return texts.some((t) => !!t && t.toLowerCase().includes(q));
}

function Tree({ board, draft, query, onChange }: { board: Board; draft: ScopeDraft; query: string; onChange: (d: ScopeDraft) => void }) {
  const byId = useMemo(() => new Map(board.screens.map((s) => [s.id, s])), [board]);
  // Lanes with some (not all) screens picked start open, so what is picked is visible.
  const [openLanes, setOpenLanes] = useState<ReadonlySet<string>>(() => new Set(board.sections.flatMap((s) => s.lanes.filter((l) => laneState(draft, l) === "mixed").map((l) => l.flow.id))));
  const on = scopedScreens(board, draft);
  const screenHit = (s: BoardScreen | undefined) => !!s && matches(query, s.title, s.id, s.route);

  const sections = board.sections
    .map((section) => {
      const loose = looseScreens(board, section);
      const sectionHit = !query || matches(query, section.app.title, section.app.id);
      const lanes = section.lanes
        .map((lane) => {
          const laneHit = sectionHit || matches(query, lane.flow.name, lane.flow.id);
          const screens = laneHit ? lane.screenIds : lane.screenIds.filter((id) => screenHit(byId.get(id)));
          return { lane, screens, open: !!query && !laneHit ? true : openLanes.has(lane.flow.id) };
        })
        .filter((l) => l.screens.length > 0 || (!query && l.lane.screenIds.length === 0));
      const looseShown = sectionHit ? loose : loose.filter((id) => screenHit(byId.get(id)));
      return { section, loose, lanes, looseShown };
    })
    .filter((s) => s.lanes.length > 0 || s.looseShown.length > 0);

  if (sections.length === 0)
    return (
      <EmptyState icon="search" title={query ? "Nothing matches" : "The base board has no screens yet"} size="compact">
        {query ? "Try a screen title, a route or a flow name." : "Capture all on the base page first, then pick from its screens."}
      </EmptyState>
    );

  const toggleOpen = (id: string) =>
    setOpenLanes((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="scope__tree">
      {sections.map(({ section, loose, lanes, looseShown }) => (
        <SectionBlock key={section.app.id} section={section} loose={loose} draft={draft} onChange={onChange}>
          {lanes.map(({ lane, screens, open }) => (
            <LaneRow key={lane.flow.id} lane={lane} draft={draft} open={open} onToggleOpen={() => toggleOpen(lane.flow.id)} onChange={onChange}>
              {screens.map((id) => {
                const s = byId.get(id);
                return s ? <ScreenRow key={id} screen={s} checked={on.has(id)} onChange={(v) => onChange(toggleScreen(board, draft, id, v))} /> : null;
              })}
            </LaneRow>
          ))}
          {looseShown.length > 0 && (
            <li className="scope-lane">
              <div className="scope-lane__row scope-lane__row--plain">
                <span className="scope-lane__name">Other screens</span>
              </div>
              <ul className="scope__screens">
                {looseShown.map((id) => {
                  const s = byId.get(id);
                  return s ? <ScreenRow key={id} screen={s} checked={on.has(id)} onChange={(v) => onChange(toggleScreen(board, draft, id, v))} /> : null;
                })}
              </ul>
            </li>
          )}
        </SectionBlock>
      ))}
    </div>
  );
}

function SectionBlock({ section, loose, draft, onChange, children }: { section: BoardSection; loose: string[]; draft: ScopeDraft; onChange: (d: ScopeDraft) => void; children: ReactNode }) {
  const state = sectionState(draft, section, loose);
  const total = section.lanes.reduce((n, l) => n + l.screenIds.length, 0) + loose.length;
  return (
    <section className="scope__group" aria-label={section.app.title}>
      <header className="scope__group-head">
        <Checkbox checked={state} onChange={(v) => onChange(toggleSection(draft, section, v, loose))} label={<span className="scope__section-title">{section.app.title}</span>} className="scope__section-check" />
        <span className="scope__meta">
          <Icon name={section.app.platform === "web" ? "monitor" : "phone"} size={13} /> {plural(total, "screen")}
        </span>
      </header>
      <ul className="scope__lanes">{children}</ul>
    </section>
  );
}

function LaneRow({ lane, draft, open, onToggleOpen, onChange, children }: { lane: BoardLane; draft: ScopeDraft; open: boolean; onToggleOpen: () => void; onChange: (d: ScopeDraft) => void; children: ReactNode }) {
  const state = laneState(draft, lane);
  const whole = draft.flows.has(lane.flow.id);
  const picked = lane.screenIds.filter((id) => whole || draft.screens.has(id)).length;
  return (
    <li className={cx("scope-lane", open && "is-open")}>
      <div className="scope-lane__row">
        <button type="button" className="scope-lane__toggle" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} the screens of ${lane.flow.name}`} onClick={onToggleOpen} disabled={lane.screenIds.length === 0}>
          <Icon name={open ? "chevron-down" : "chevron-right"} size={13} />
        </button>
        <Checkbox checked={state} onChange={(v) => onChange(toggleLane(draft, lane, v))} label={<span className="scope-lane__name">{lane.flow.name}</span>} className="scope-lane__check" />
        <span className="scope__meta">
          {whole ? "Whole flow" : picked > 0 ? `${picked} of ${lane.screenIds.length}` : plural(lane.screenIds.length, "screen")}
        </span>
      </div>
      {open && <ul className="scope__screens">{children}</ul>}
    </li>
  );
}

function ScreenRow({ screen, checked, hint, onChange }: { screen: BoardScreen; checked: boolean; hint?: string; onChange: (on: boolean) => void }) {
  return (
    <li className={cx("scope-screen", checked && "is-on")}>
      <Checkbox
        checked={checked}
        onChange={onChange}
        className="scope-screen__check"
        label={
          <span className="scope-screen__main">
            <span className={cx("scope-screen__thumb", screen.current && screen.current.width > screen.current.height && "scope-screen__thumb--wide")} aria-hidden="true">
              {screen.current ? <img src={thumbUrl(screen.current, 52, 2)} alt="" loading="lazy" decoding="async" /> : <Icon name="image" size={12} />}
            </span>
            <span className="scope-screen__text">
              <span className="scope-screen__title">{screen.title}</span>
              <span className="scope-screen__sub">{hint ?? screen.route ?? screen.id}</span>
            </span>
          </span>
        }
      />
    </li>
  );
}
