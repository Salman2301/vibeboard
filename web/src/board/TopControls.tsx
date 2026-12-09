// Top bar controls of the board: branch panel, time travel, capture menu, new flow dialog, and on the
// base explore page the explore budget with Explore with T3.
import { useEffect, useState, type ReactNode } from "react";
import type { ChangedFile, CommitRef, Id, Page, Task } from "../../../src/shared/types";
import { api } from "../api";
import { navigate, paths, setQuery } from "../router";
import { action, useCatalog, useGit } from "../state";
import {
  Badge,
  Button,
  Dialog,
  ErrorState,
  Icon,
  Menu,
  ModelPicker,
  Popover,
  RelativeTime,
  Segmented,
  Select,
  Sheet,
  SkeletonText,
  Switch,
  TextArea,
  TextField,
  cx,
  formatDateTime,
  plural,
  toast,
  useIsPhone,
  type MenuItem,
} from "../ui";
import { openCode } from "../code/store";
import { setOnlyAffected, useBoardUi } from "./boardStore";
import { useBoardCtx, type BoardCtx } from "./context";
import { thumbUrl } from "./shotImage";

// ---------------------------------------------------------------- branch

const WHERE: { id: ChangedFile["where"]; label: string }[] = [
  { id: "committed", label: "Committed on the branch" },
  { id: "staged", label: "Staged" },
  { id: "unstaged", label: "Unstaged" },
  { id: "untracked", label: "Untracked" },
];
const KIND_LETTER: Record<ChangedFile["kind"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R", untracked: "U" };

function BranchPanel({ close, onTimeTravel }: { close: () => void; onTimeTravel?: () => void }) {
  const ctx = useBoardCtx();
  const git = useGit(ctx.slug);
  const only = useBoardUi((s) => s.onlyAffected);
  const [busy, setBusy] = useState(false);
  if (git.loading) return <div className="branch-panel"><SkeletonText lines={6} /></div>;
  if (!git.data) return <div className="branch-panel"><ErrorState error={git.error} onRetry={git.reload} size="compact" /></div>;
  const { state, branch } = git.data;
  const files = branch?.files ?? [];
  const affected = (branch?.affectedScreens ?? []).map((id) => ctx.screens.get(id)).filter((s): s is NonNullable<typeof s> => !!s);
  return (
    <div className="branch-panel">
      <div className="branch-panel__head">
        <Icon name="git-branch" size={16} />
        <span className="branch-panel__name">{state.branch ?? "detached HEAD"}</span>
        <span className="branch-panel__vs">vs {branch?.base ?? ctx.board.project.baseBranch}</span>
      </div>
      <div className="branch-panel__chips">
        {branch && (
          <>
            <Badge tone={branch.ahead ? "agent" : "neutral"} icon="arrow-up-right">
              {branch.ahead} ahead
            </Badge>
            <Badge tone={branch.behind ? "needs" : "neutral"} icon="arrow-left">
              {branch.behind} behind
            </Badge>
          </>
        )}
        {state.dirty ? (
          <Badge tone="uncommitted" className="badge--dashed">
            Uncommitted changes
          </Badge>
        ) : (
          <Badge tone="done" icon="check">
            Clean
          </Badge>
        )}
        {state.quality !== "ok" && (
          <Badge tone="needs" icon="warning" title="Some files could not be hashed">
            Git state {state.quality}
          </Badge>
        )}
      </div>
      {files.length === 0 ? (
        <p className="branch-panel__empty">No changes against {branch?.base ?? "the base branch"}.</p>
      ) : (
        <div className="branch-panel__files">
          {WHERE.map((w) => {
            const list = files.filter((f) => f.where === w.id);
            if (!list.length) return null;
            return (
              <section key={w.id} className="branch-panel__group">
                <h4>
                  {w.label} <span>{list.length}</span>
                </h4>
                <ul>
                  {list.map((f) => {
                    const path = (
                      <>
                        <span className="file-row__kind" title={f.kind}>
                          {KIND_LETTER[f.kind]}
                        </span>
                        <span className="file-row__path" title={f.path}>
                          <span className="file-row__dir">{f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/") + 1) : ""}</span>
                          {f.path.slice(f.path.lastIndexOf("/") + 1)}
                        </span>
                      </>
                    );
                    // A file still on disk opens in the code viewer; a deleted one has nothing to open.
                    return (
                      <li key={f.path} className={`file-row file-row--${f.kind}`}>
                        {f.kind === "deleted" || !ctx.owner ? (
                          path
                        ) : (
                          <button
                            type="button"
                            className="file-row__open"
                            onClick={() => {
                              close();
                              openCode({ path: f.path });
                            }}
                            title={`Open ${f.path}`}
                          >
                            {path}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}
      <section className="branch-panel__group">
        <h4>
          Screens these make stale <span>{affected.length}</span>
        </h4>
        {affected.length === 0 ? (
          <p className="branch-panel__empty">No screen is affected.</p>
        ) : (
          <div className="branch-panel__screens">
            {affected.map((s) => (
              <button
                key={s.id}
                type="button"
                className="mini-screen"
                onClick={() => {
                  close();
                  ctx.flyToScreen(s.id, { pulse: true });
                }}
              >
                <span className="mini-screen__img">{s.current && <img src={thumbUrl(s.current, 70, 2)} alt="" loading="lazy" decoding="async" />}</span>
                <span className="mini-screen__title">{s.title}</span>
              </button>
            ))}
          </div>
        )}
      </section>
      <div className="branch-panel__footer">
        {onTimeTravel && (
          <Button size="sm" variant="ghost" icon="time-travel" onClick={onTimeTravel} title="The board at any commit, branch or tag">
            Time travel
          </Button>
        )}
        <Switch size="sm" checked={only} onChange={(v) => setOnlyAffected(v)} label={`Show only the ${plural(affected.length, "affected screen")}`} disabled={!affected.length} />
        {ctx.owner && (
          <Button
            size="sm"
            variant="primary"
            icon="refresh"
            loading={busy}
            disabled={!state.dirty}
            onClick={async () => {
              setBusy(true);
              const runs = await action(() => api.capture(ctx.slug, { uncommitted: true }));
              setBusy(false);
              if (runs) {
                toast.success(`Capturing uncommitted: ${plural(runs.length, "run")} queued`);
                close();
              }
            }}
          >
            Capture uncommitted
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * The branch menu: changed files (each opens in the code viewer), the screens they make stale, Capture uncommitted, and
 * Time travel (`timeTravel`, the base page: the popover turns into the time travel panel).
 */
export function BranchButton({ openFromQuery, timeTravel = null }: { openFromQuery: boolean; timeTravel?: { current: string | null; compare: string | null } | null }) {
  const ctx = useBoardCtx();
  const git = useGit(ctx.owner ? ctx.slug : null);
  const phone = useIsPhone();
  const [open, setOpen] = useState(openFromQuery);
  const [view, setView] = useState<"branch" | "time">("branch");
  useEffect(() => {
    if (openFromQuery) setOpen(true);
  }, [openFromQuery]);
  const only = useBoardUi((s) => s.onlyAffected);
  if (!ctx.owner) {
    const b = ctx.board.git?.branch;
    return b ? (
      <span className="branch-btn branch-btn--static">
        <Icon name="git-branch" size={14} />
        <span className="branch-btn__name">{b}</span>
      </span>
    ) : null;
  }
  const st = git.data?.state;
  const n = git.data?.branch?.files.length ?? 0;
  const dirty = !!st?.dirty;
  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) setView("branch");
        if (!v && openFromQuery) setQuery({ panel: null });
      }}
      placement="bottom-end"
      width={view === "time" ? 380 : 400}
      maxHeight="min(78vh, 680px)"
      title={view === "time" ? "Time travel" : "Branch"}
      trigger={(p) => (
        <button {...p} type="button" className={cx("branch-btn", phone && "branch-btn--icon", dirty && "branch-btn--dirty", only && "branch-btn--narrowed", git.status === "error" && "branch-btn--error")} aria-label={`Branch ${st?.branch ?? ""}: ${plural(n, "changed file")}`}>
          <Icon name="git-branch" size={14} />
          {git.loading ? (
            !phone && <span className="branch-btn__name">…</span>
          ) : git.status === "error" && !git.data ? (
            !phone && <span className="branch-btn__name">Branch unknown</span>
          ) : (
            phone ? (
              (dirty || only) && <span className="branch-btn__dot" aria-hidden="true" />
            ) : (
              <>
                <span className="branch-btn__name">{st?.branch ?? "detached"}</span>
                <span className="branch-btn__n">{only ? `only ${git.data?.branch?.affectedScreens.length ?? 0}` : n ? n : "clean"}</span>
              </>
            )
          )}
        </button>
      )}
    >
      {(close) => (view === "time" && timeTravel ? <TimeTravelPanel close={close} current={timeTravel.current} compare={timeTravel.compare} /> : <BranchPanel close={close} onTimeTravel={timeTravel ? () => setView("time") : undefined} />)}
    </Popover>
  );
}

// ---------------------------------------------------------------- time travel

function useGitLog(slug: string, enabled: boolean): { commits: CommitRef[] | null; error: string | null; reload: () => void } {
  const [st, setSt] = useState<{ commits: CommitRef[] | null; error: string | null; n: number }>({ commits: null, error: null, n: 0 });
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    api.gitLog(slug, { limit: 40 }).then(
      (commits) => alive && setSt((s) => ({ ...s, commits, error: null })),
      (err: unknown) => alive && setSt((s) => ({ ...s, error: err instanceof Error ? err.message : "Couldn't read the git log" })),
    );
    return () => {
      alive = false;
    };
  }, [slug, enabled, st.n]);
  return { commits: st.commits, error: st.error, reload: () => setSt((s) => ({ ...s, n: s.n + 1, error: null })) };
}

function refName(c: CommitRef): string {
  const named = c.refs.map((r) => r.replace(/^HEAD -> /, "")).find((r) => !r.startsWith("origin/"));
  return named ?? c.short;
}

function TimeTravelPanel({ close, current, compare }: { close: () => void; current: string | null; compare: string | null }) {
  const ctx = useBoardCtx();
  const [mode, setMode] = useState<"view" | "compare">(compare ? "compare" : "view");
  const { commits, error, reload } = useGitLog(ctx.slug, true);
  const [custom, setCustom] = useState("");
  const [a, setA] = useState(current ?? "");
  const [b, setB] = useState(compare ?? "working");
  useEffect(() => {
    if (commits && !a && commits[1]) setA(refName(commits[Math.min(5, commits.length - 1)]));
  }, [commits, a]);
  const go = (ref: string | null) => {
    setQuery({ ref, compare: null, screen: null, v: null }, { replace: false });
    close();
  };
  const options = [{ value: "working", label: "Working tree (now)" }, ...(commits ?? []).map((c) => ({ value: refName(c), label: `${refName(c)} · ${c.subject}` }))];
  return (
    <div className="tt-panel">
      <Segmented
        label="Time travel mode"
        size="sm"
        value={mode}
        onChange={setMode}
        items={[
          { id: "view", label: "View a ref", icon: "history" },
          { id: "compare", label: "Compare two refs", icon: "split-view" },
        ]}
      />
      {mode === "view" ? (
        <>
          <form
            className="tt-panel__custom"
            onSubmit={(e) => {
              e.preventDefault();
              if (custom.trim()) go(custom.trim());
            }}
          >
            <TextField label="Branch, tag or commit" hideLabel size="sm" mono icon="git-commit" placeholder="Branch, tag or sha" value={custom} onChange={(e) => setCustom(e.target.value)} />
            <Button size="sm" type="submit" disabled={!custom.trim()}>
              Go
            </Button>
          </form>
          <ol className="timeline" aria-label="Commits">
            <li>
              <button type="button" className={cx("timeline__item", !current && "is-current")} onClick={() => go(null)}>
                <span className="timeline__dot timeline__dot--now" />
                <span className="timeline__text">
                  <span className="timeline__subject">Working tree</span>
                  <span className="timeline__meta">{ctx.board.git?.dirty ? "with uncommitted changes" : "what's on disk now"}</span>
                </span>
                {!current && <Icon name="check" size={14} />}
              </button>
            </li>
            {error ? (
              <li className="timeline__error">
                <ErrorState error={error} onRetry={reload} size="compact" />
              </li>
            ) : !commits ? (
              <li className="timeline__loading">
                <SkeletonText lines={5} />
              </li>
            ) : (
              commits.map((c) => {
                const name = refName(c);
                const on = current === name || current === c.short || current === c.sha;
                return (
                  <li key={c.sha}>
                    <button type="button" className={cx("timeline__item", on && "is-current")} onClick={() => go(name)}>
                      <span className="timeline__dot" />
                      <span className="timeline__text">
                        <span className="timeline__subject">{c.subject}</span>
                        <span className="timeline__meta">
                          <code>{c.short}</code> · {c.author} · <RelativeTime date={c.at} />
                        </span>
                        {c.refs.length > 0 && (
                          <span className="timeline__refs">
                            {c.refs.map((r) => (
                              <span key={r} className="ref-chip">
                                {r.replace(/^HEAD -> /, "")}
                              </span>
                            ))}
                          </span>
                        )}
                      </span>
                      {on && <Icon name="check" size={14} />}
                    </button>
                  </li>
                );
              })
            )}
          </ol>
        </>
      ) : (
        <div className="tt-panel__compare">
          <p className="tt-panel__help">Every screen at two points in history, side by side, with the share of pixels that changed.</p>
          <Select label="Before" size="sm" value={a} onChange={(e) => setA(e.target.value)} options={[{ value: "", label: commits ? "Pick a ref…" : "Loading…" }, ...options.filter((o) => o.value !== "working")]} />
          <Select label="After" size="sm" value={b} onChange={(e) => setB(e.target.value)} options={options} />
          <Button
            variant="primary"
            icon="split-view"
            disabled={!a || a === b}
            onClick={() => {
              setQuery({ ref: a, compare: b, screen: null, v: null }, { replace: false });
              close();
            }}
          >
            Compare
          </Button>
        </div>
      )}
    </div>
  );
}

export function TimeTravelButton({ refName: current, compare, label }: { refName: string | null; compare: string | null; label?: ReactNode }) {
  const phone = useIsPhone();
  return (
    <Popover
      placement="bottom-end"
      width={380}
      maxHeight="min(78vh, 640px)"
      title="Time travel"
      trigger={(p) => (
        <button {...p} type="button" className={cx("tt-btn", current && "tt-btn--active", !current && "tt-btn--icon")} aria-label={current ? `Time travel: viewing ${current}` : "Time travel: viewing the working tree"} title="Time travel: the board at any commit, branch or tag">
          <Icon name="time-travel" size={15} />
          {!phone && current && <span className="tt-btn__label">{label ?? (compare ? `${current} ↔ ${compare === "working" ? "now" : compare}` : current)}</span>}
        </button>
      )}
    >
      {(close) => <TimeTravelPanel close={close} current={current} compare={compare} />}
    </Popover>
  );
}

/** Phones: the time travel panel in a bottom sheet (opened from the board menu). */
export function TimeTravelSheet({ open, onClose, current, compare }: { open: boolean; onClose: () => void; current: string | null; compare: string | null }) {
  return (
    <Sheet open={open} onClose={onClose} title="Time travel" height="full">
      {open && <TimeTravelPanel close={onClose} current={current} compare={compare} />}
    </Sheet>
  );
}

// ---------------------------------------------------------------- capture menu + new flow

export function NewFlowDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ctx = useBoardCtx();
  const catalog = useCatalog();
  const [text, setText] = useState("");
  const [model, setModel] = useState<Parameters<typeof api.launchTask>[1]["model"]>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!text.trim()) return;
    setBusy(true);
    const t = await action(() => api.launchTask(ctx.slug, { kind: "new-flow", text: text.trim(), model }));
    setBusy(false);
    if (t) {
      toast.success(`Thread #${t.number} is writing the flow`, "Its proposed lane shows up dashed when the first try is captured.");
      setText("");
      onClose();
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New flow"
      icon="plus"
      tone="agent"
      description="Describe a screen, or the journey to it, in one sentence. T3 writes a flow for the screen it ends on, vibeboard captures it, and the screen shows up as a proposed lane you can review and apply."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon="send" loading={busy} disabled={!text.trim()} onClick={submit}>
            Start the task
          </Button>
        </>
      }
    >
      <div className="new-flow">
        <TextArea
          label="The screen or journey"
          value={text}
          onChange={(e) => setText(e.target.value)}
          minRows={3}
          placeholder="Describe the screen to reach, or the journey to it"
          data-autofocus=""
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <div className="new-flow__model">
          <span className="new-flow__label">Model</span>
          <ModelPicker value={model ?? null} onChange={setModel} catalog={catalog} allowDefault defaultLabel="T3 default" size="sm" />
        </div>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- explore (base page)

/** New screens one Explore may capture when neither the launch nor the page says. */
export const DEFAULT_BUDGET = 20;

/** Another environment's explore page (not the base page): it captures that branch's code. */
export function envPage(page: Page | null): Page | null {
  return page && page.kind === "explore" && !page.base ? page : null;
}

/** The budget of the next explore launch: the one picked in the top bar, else the page's default. */
export function useBudget(): number {
  const ctx = useBoardCtx();
  const chosen = useBoardUi((s) => s.budget);
  return chosen ?? ctx.page?.budget ?? DEFAULT_BUDGET;
}

/**
 * Explore with T3 on the base page with the budget. The page's live explore thread takes the items when
 * there is one (its next try), else a new explore task starts. Without pages: a plain explore task.
 */
export function useExplore(): (input?: { roles?: string[]; frontierIds?: Id[]; what?: string }) => Promise<Task | null> {
  const ctx = useBoardCtx();
  const budget = useBudget();
  return async (input = {}) => {
    const page = ctx.page;
    const known = new Set(ctx.tasksByNumber.keys());
    const t = page
      ? await action(() => api.exploreMore(ctx.slug, page.id, { budget, roles: input.roles, frontierIds: input.frontierIds }))
      : await action(() => api.launchTask(ctx.slug, { kind: "explore" }));
    if (!t) return null;
    if (known.has(t.number)) toast.success(`Sent to thread #${t.number}`, "Its next try explores these too.");
    else toast.success(`Thread #${t.number} is exploring${input.what ? ` ${input.what}` : " the app"}`, page ? `Up to ${plural(budget, "new screen")}; its proposed lanes show up dashed for review.` : "Proposed lanes appear dashed for review.");
    return t;
  };
}

// ---------------------------------------------------------------- capture menu

type CaptureInput = { flowIds?: string[]; screenIds?: string[]; app?: string; uncommitted?: boolean; fetch?: boolean };

/** Capture on the board's page: the main checkout (base page) or the page's own worktree (another environment, a PR). */
export async function capturePage(ctx: Pick<BoardCtx, "slug" | "page" | "board">, input: CaptureInput, what: string): Promise<void> {
  const page = ctx.page && !ctx.page.base ? ctx.page : null;
  // Page captures take flows and screens: an app is its lanes.
  const flowIds = input.app ? ctx.board.sections.find((s) => s.app.id === input.app)?.lanes.map((l) => l.flow.id) : input.flowIds;
  const runs = page
    ? await action(() => api.capturePage(ctx.slug, page.id, { flowIds, screenIds: input.screenIds, fetch: input.fetch }))
    : await action(() => api.capture(ctx.slug, { flowIds: input.flowIds, screenIds: input.screenIds, app: input.app, uncommitted: input.uncommitted }));
  if (runs) toast.success(`${what}: ${plural(runs.length, "run")} queued`, "Follow them in Runs; screens update as shots land.");
}

/** The Capture menu: Capture all on the base page; another environment captures its branch's code
 *  (optionally fetching it first). On phones it is the board's one overflow menu: time travel, the Files
 *  and Git sheets (onPanel), Explore with T3 and the capture actions behind a single button, so the top
 *  bar keeps room for the project name. */
export function CaptureMenu({ onNewFlow, onMemory, onTimeTravel, timeTravelLabel, onPanel }: { onNewFlow: () => void; onMemory: () => void; onTimeTravel?: () => void; timeTravelLabel?: string | null; onPanel?: (panel: "files" | "git") => void }) {
  const ctx = useBoardCtx();
  const phone = useIsPhone();
  const explore = useExplore();
  const budget = useBudget();
  const env = envPage(ctx.page);
  const branch = env ? (env.branch ?? env.title) : null;
  const capture = (input: CaptureInput, what: string) => void capturePage(ctx, input, what);
  const apps = ctx.board.sections.map((s) => ({ app: s.app, flows: s.lanes.length }));
  const appIcon = (p: string) => (p === "web" ? "monitor" : "phone") as "monitor" | "phone";
  const more: MenuItem[] = [
    { type: "separator" },
    { id: "accounts", label: "Sign-ins…", icon: "users", hint: "Roles flows sign in as", onSelect: ctx.openAccounts },
    { id: "memory", label: "Project memory…", icon: "sparkle", hint: "What agents have learned", onSelect: onMemory },
    { id: "runs", label: "Open Runs", icon: "play", onSelect: () => navigate(paths.projectRuns(ctx.slug)) },
  ];
  const baseItems = (): MenuItem[] => [
    { type: "label", label: "Capture" },
    {
      id: "all",
      label: "Capture all",
      icon: "refresh",
      hint: "Every flow",
      onSelect: async () => {
        const runs = await action(() => api.captureAll(ctx.slug));
        if (runs) toast.success(`Capturing every flow: ${plural(runs.length, "run")} queued`);
      },
    },
    ...apps.map(({ app, flows }) => ({ id: `app:${app.id}`, label: `Capture ${app.title}`, icon: appIcon(app.platform), hint: plural(flows, "flow"), onSelect: () => capture({ app: app.id }, `Capturing ${app.title}`) })),
    { id: "uncommitted", label: "Capture uncommitted", icon: "git-branch", hint: "Affected screens", disabled: !ctx.board.git?.dirty, onSelect: () => capture({ uncommitted: true }, "Capturing uncommitted") },
    { type: "separator" },
    { type: "label", label: "With T3" },
    { id: "explore", label: "Explore with T3", icon: "compass", hint: ctx.page ? `Up to ${budget} new screens` : "Propose flows", onSelect: () => void explore() },
    { id: "new-flow", label: "New flow…", icon: "plus", hint: "T3 writes the flow", onSelect: onNewFlow },
    ...more,
  ];
  const envItems = (): MenuItem[] => [
    { type: "label", label: `${branch} code, run locally` },
    { id: "page", label: `Capture ${branch}`, icon: "refresh", hint: "Every flow", onSelect: () => capture({}, `Capturing ${branch}`) },
    { id: "fetch", label: "Fetch & capture", icon: "git-branch", hint: `git fetch origin ${branch} first`, onSelect: () => capture({ fetch: true }, `Fetching and capturing ${branch}`) },
    ...apps.map(({ app, flows }) => ({ id: `app:${app.id}`, label: `Capture ${app.title}`, icon: appIcon(app.platform), hint: plural(flows, "flow"), onSelect: () => capture({ app: app.id }, `Capturing ${app.title} on ${branch}`) })),
    ...more,
  ];
  const views: MenuItem[] = phone
    ? [
        ...(onTimeTravel ? ([{ id: "time-travel", label: timeTravelLabel ? `Time travel: ${timeTravelLabel}` : "Time travel…", icon: "time-travel", hint: "The board at any commit", onSelect: onTimeTravel }] as MenuItem[]) : []),
        ...(onPanel
          ? ([
              { id: "files", label: "Files", icon: "file", hint: "The code of this page", onSelect: () => onPanel("files") },
              { id: "git", label: "Git", icon: "git-commit", hint: "Commits, pushed or not", onSelect: () => onPanel("git") },
            ] as MenuItem[])
          : []),
      ]
    : [];
  const items: MenuItem[] = [...(views.length ? [...views, { type: "separator" } as const] : []), ...(ctx.owner ? (env ? envItems() : baseItems()) : [])];
  if (!items.length) return null;
  if (phone) {
    return (
      <Menu
        label="Board"
        items={items}
        trigger={(p) => (
          <button {...p} type="button" className={cx("tt-btn", "tt-btn--icon", timeTravelLabel && "tt-btn--active")} aria-label="Board menu: time travel and capture">
            <Icon name="more" size={18} />
          </button>
        )}
      />
    );
  }
  return (
    <Menu
      label="Capture"
      width={300}
      items={items}
      trigger={(p) => (
        <Button {...p} variant="secondary" size="sm" icon="play" iconRight="chevron-down" aria-label={branch ? `Capture ${branch}` : "Capture"}>
          {branch ? `Capture ${branch}` : "Capture"}
        </Button>
      )}
    />
  );
}

/** Banner over the canvas while time travelling. */
export function TimeTravelBanner({ refName: ref, sha, at }: { refName: string; sha: string; at: string | null }) {
  return (
    <div className="tt-banner" role="status">
      <Icon name="time-travel" size={15} />
      <span>
        Viewing <b>{ref}</b>
        {sha && !sha.startsWith(ref) && <code>{sha.slice(0, 7)}</code>}
        {at && <span className="tt-banner__date"> · {formatDateTime(at)}</span>}
      </span>
      <span className="tt-banner__ro">Read-only</span>
      <button type="button" className="tt-banner__back" onClick={() => setQuery({ ref: null, compare: null }, { replace: false })}>
        Back to working tree
      </button>
    </div>
  );
}

