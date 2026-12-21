// The top bar actions of a work page (TopBar's `actions` slot): Issue, PR, branch + Git, Files, and the
// page's thread (opens in the side panel, Open in T3) or Work on this in T3. Edit scope is the board's own Scope
// button (BoardPage), which opens the same ScopeEditor. Under the bar, the page's status banner
// (§8.14). Phones, and desktops where the bar doesn't fit next to the title, get one "Change" sheet
// with the same parts plus Edit scope (§8.15). Files opens the board side panel's Files tab
// (?panel=files). It also renders the scope editor and the files panel once, for whatever opens them
// (openScope, openFiles).
import { settlePage } from "../shell/ProjectNav";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import type { Board, ModelSelection, Page, Task } from "../../../src/shared/types";
import { api } from "../api";
import { Link, paths, setQuery, useQueryParam } from "../router";
import { action, useCatalog, useViewer } from "../state";
import { TASK_KIND_META, WorkingDot } from "../task";
import { Button, Icon, ModelPicker, Popover, Sheet, Tabs, TaskStateChip, TextArea, Tooltip, cx, shortSha, useIsPhone } from "../ui";
import { usePageGit, usePageTasks, type PageGit, type PageTasks } from "./data";
import { openWorkThread } from "./drawer";
import { FilesBody, FilesPanel } from "./FilesPanel";
import { GitChip, GitPanel } from "./GitMenu";
import { IssueChip, IssueDetails } from "./IssuePopover";
import { closeFiles, closeScope, closeWorkPanels, openScope, setChangeSheet, useWorkPanels } from "./panels";
import { PrChip, PrDetails } from "./PrPopover";
import { ScopeEditor } from "./ScopeEditor";
import "./work.css";

export interface WorkPageProps {
  slug: string;
  page: Page;
  board: Board;
}

export function WorkTopBar({ slug, page }: WorkPageProps) {
  const owner = useViewer()?.role === "owner";
  const phone = useIsPhone();
  const tasks = usePageTasks(slug, page);
  // Refetch the git state when the page or its newest task moves on (a try landed, a stash, a PR update).
  const git = usePageGit(slug, page, `${page.updatedAt}|${tasks.latest?.id}:${tasks.latest?.updatedAt}`, owner);
  useEffect(() => closeWorkPanels, [page.id]);
  const anchor = useRef<HTMLDivElement>(null);
  const roomy = useRoomy(anchor, `${page.id}|${page.title}|${!!page.issue}|${!!page.pr}|${tasks.live?.id}`);
  const compact = phone || !roomy;
  const filesOpen = useQueryParam("panel") === "files";

  if (!owner) return <GuestLinks page={page} />;
  return (
    <>
      {compact ? (
        <div className="work-bar" ref={anchor}>
          <Button size="sm" icon="git-branch" onClick={() => setChangeSheet(true)} className="work-change-btn" title="Issue, PR, Git, Files and T3">
            Change
          </Button>
        </div>
      ) : (
        <div className="work-bar" ref={anchor}>
          <IssueChip slug={slug} page={page} />
          <PrChip slug={slug} page={page} git={git} />
          <GitChip page={page} git={git} live={tasks.live} />
          <Tooltip label="Files: what changed, and the code at the head">
            <button type="button" className={cx("work-chip work-chip--files", filesOpen && "is-pressed")} onClick={() => setQuery({ panel: "files", comment: null })} aria-label="Files" aria-pressed={filesOpen}>
              <Icon name="file" size={14} />
              <span className="work-wide">Files</span>
            </button>
          </Tooltip>
          <span className="work-bar__sep" aria-hidden="true" />
          <T3Actions slug={slug} page={page} tasks={tasks} />
          {page.status === "active" && (
            <Tooltip label="Mark settled: nothing left to do here, it folds into Done">
              <button type="button" className="work-chip" onClick={() => void settlePage(slug, page, true)} aria-label="Mark settled">
                <Icon name="check" size={14} />
                <span className="work-wide">Settle</span>
              </button>
            </Tooltip>
          )}
        </div>
      )}
      <WorkBanner slug={slug} page={page} tasks={tasks} git={git} />
      {compact && <ChangeSheet slug={slug} page={page} tasks={tasks} git={git} />}
      <PanelHosts slug={slug} page={page} />
    </>
  );
}

/**
 * Whether the full bar fits in the top bar next to the page title and the global buttons. The top bar
 * is not ours, so this watches it: when its right cluster overflows, the bar collapses into "Change"
 * and remembers how wide the top bar must get to fit again. `content` changes (another title, a PR
 * linked) try the full bar again.
 */
function useRoomy(anchor: RefObject<HTMLElement | null>, content: string): boolean {
  const [roomy, setRoomy] = useState(true);
  const needed = useRef(0);
  const [seen, setSeen] = useState(content);
  if (seen !== content) {
    setSeen(content);
    setRoomy(true);
  }
  useLayoutEffect(() => {
    const el = anchor.current;
    const bar = el?.closest<HTMLElement>(".topbar");
    const right = el?.closest<HTMLElement>(".topbar__right");
    if (!el || !bar || !right) return;
    const check = () => {
      if (roomy) {
        // The bar's chips don't shrink: when the top bar runs out of room, they overflow the bar (or the bar the cluster).
        const over = Math.max(right.scrollWidth - right.clientWidth, el.scrollWidth - el.clientWidth);
        if (over > 1) {
          needed.current = bar.clientWidth + over;
          setRoomy(false);
        }
      } else if (bar.clientWidth >= needed.current) setRoomy(true);
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(bar);
    ro.observe(el);
    return () => ro.disconnect();
  }, [anchor, roomy, seen]);
  return roomy;
}

function PanelHosts({ slug, page }: { slug: string; page: Page }) {
  const { scope, files } = useWorkPanels();
  return (
    <>
      <ScopeEditor slug={slug} page={page} open={scope} onClose={closeScope} />
      <FilesPanel slug={slug} page={page} open={files} onClose={closeFiles} />
    </>
  );
}

/** Guests: the issue and PR as plain links (their details and every action are the owner's). */
function GuestLinks({ page }: { page: Page }) {
  if (!page.issue && !page.pr) return null;
  return (
    <div className="work-bar">
      {page.issue && (
        <a className={cx("work-chip", `work-chip--${page.issue.state}`)} href={page.issue.url} target="_blank" rel="noreferrer noopener" title={page.issue.title}>
          <span className="work-chip__dot" aria-hidden="true" />
          <span className="work-chip__kind">Issue</span>
          <span className="work-chip__n">#{page.issue.number}</span>
        </a>
      )}
      {page.pr && (
        <a className={cx("work-chip", `work-chip--${page.pr.state}`)} href={page.pr.url} target="_blank" rel="noreferrer noopener">
          <Icon name="pull-request" size={14} className="work-chip__icon" />
          <span className="work-chip__kind">PR</span>
          <span className="work-chip__n">#{page.pr.number}</span>
        </a>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- T3

/** The thread in the side panel (closing the phone sheet it may be opened from). */
function openTask(n: number): void {
  setChangeSheet(false);
  openWorkThread(n);
}

function T3Actions({ slug, page, tasks, stacked }: { slug: string; page: Page; tasks: PageTasks; stacked?: boolean }) {
  const { live, latest } = tasks;
  const task = live ?? latest;
  const link = task?.thread?.link ?? null;
  return (
    <div className={cx("work-t3", stacked && "work-t3--stacked")}>
      {task && (
        <button type="button" className="work-chip work-chip--task" onClick={() => openTask(task.number)} aria-label={`Thread #${task.number}: ${task.title} (${task.state})`} title={task.title}>
          <Icon name={TASK_KIND_META[task.kind].icon} size={14} />
          <WorkingDot task={task} />
          <span>Thread #{task.number}</span>
          <TaskStateChip state={task.state} tryNumber={task.iterations.at(-1)?.n} kind={task.kind} />
        </button>
      )}
      {link && (
        <a className="btn btn--secondary btn--sm work-t3__open" href={link} aria-label="Open in T3" title="Open the thread in T3 Code">
          <span className="btn__label">
            <span className="work-wide">Open in </span>T3
          </span>
          <Icon name="arrow-up-right" size={14} className="btn__icon" />
        </a>
      )}
      {!live && page.status === "active" && <WorkOnThis slug={slug} page={page} />}
    </div>
  );
}

/** Work on this in T3: a change thread bound to the page (on a PR page it forks from the PR's head). */
function WorkOnThis({ slug, page }: { slug: string; page: Page }) {
  const catalog = useCatalog();
  const [text, setText] = useState("");
  const [model, setModel] = useState<ModelSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const what = page.pr ? `PR #${page.pr.number}` : page.issue ? `issue #${page.issue.number}` : "this change";
  return (
    <Popover
      placement="bottom-end"
      width={400}
      title="Work on this in T3"
      showTitle
      trigger={(p) => (
        <Button {...p} size="sm" variant="primary" icon="sparkle" aria-label="Work on this in T3" className="work-t3__start">
          Work on this<span className="work-wide"> in T3</span>
        </Button>
      )}
    >
      {(close) => {
        const submit = async (e: FormEvent) => {
          e.preventDefault();
          setBusy(true);
          const task = await action(() => api.pageWork(slug, page.id, { text: text.trim() || undefined, model }), { success: "Started in T3", error: "Couldn't start the thread" });
          setBusy(false);
          if (!task) return;
          setText("");
          close();
          openTask(task.number);
        };
        return (
          <form className="work-start" onSubmit={(e) => void submit(e)}>
            <p className="work-start__text">
              {page.pr ? (
                <>
                  An agent starts on {what}'s head in its own worktree. Its Apply lands on <span className="mono">{page.branch ?? "the PR branch"}</span> and pushes it, which updates the PR.
                </>
              ) : (
                <>An agent starts on {what} in its own worktree. Its tries show on this page, before and after.</>
              )}
            </p>
            <TextArea label="What to do" hint="Optional: without it the agent works from the page's title, issue or PR." placeholder={`Fix ${what}…`} value={text} onChange={(e) => setText(e.target.value)} minRows={3} />
            <div className="work-start__foot">
              <ModelPicker value={model} onChange={setModel} catalog={catalog} allowDefault defaultLabel="T3 default" size="sm" label="Model" />
              <Button type="submit" variant="primary" icon="sparkle" loading={busy}>
                Start in T3
              </Button>
            </div>
          </form>
        );
      }}
    </Popover>
  );
}

// ---------------------------------------------------------------- status banner

/** The newest task that ended the way the page did (applied / discarded). */
function endedTask(tasks: Task[], state: Task["state"]): Task | null {
  return [...tasks].reverse().find((t) => t.state === state) ?? null;
}

/**
 * Under the top bar, for pages that are done: applied or merged (the commit and the base page),
 * discarded (the last try, read-only), closed. A merged PR also offers Fast-forward <base> (§8.7).
 */
function WorkBanner({ slug, page, tasks, git }: { slug: string; page: Page; tasks: PageTasks; git: PageGit }) {
  const [busy, setBusy] = useState(false);
  const basePage = (
    <Link to={paths.board(slug)} className="work-banner__link">
      Base page
    </Link>
  );
  let tone: "done" | "merged" | "neutral" | "closed";
  let icon: "check-circle" | "git-merge" | "trash" | "x";
  let body: ReactNode;
  switch (page.status) {
    case "applied": {
      const t = endedTask(tasks.tasks, "applied");
      tone = "done";
      icon = "check-circle";
      body = (
        <>
          <span>
            Applied{t ? ` Try ${t.appliedIteration ?? "?"} on ${t.targetBranch}` : ""}
            {t?.appliedCommit && (
              <>
                {" · "}
                <Link to={paths.board(slug, { ref: t.appliedCommit })} className="work-banner__link mono" title="The board at that commit">
                  {shortSha(t.appliedCommit)}
                </Link>
              </>
            )}
          </span>
          {basePage}
        </>
      );
      break;
    }
    case "merged": {
      const behind = git.info?.baseBehindRemote ?? 0;
      const base = git.info?.base ?? "the base branch";
      tone = "merged";
      icon = "git-merge";
      body = (
        <>
          <span>
            {page.pr ? `PR #${page.pr.number} merged on GitHub` : "Merged"}
            {behind > 0 && ` · local ${base} is ${behind} behind origin`}
          </span>
          {behind > 0 && (
            <Button
              size="sm"
              icon="git-merge"
              loading={busy}
              onClick={async () => {
                setBusy(true);
                await git.run("ff-base", { success: `Fast-forwarded ${base}` });
                setBusy(false);
              }}
            >
              Fast-forward {base}
            </Button>
          )}
          {basePage}
        </>
      );
      break;
    }
    case "discarded": {
      const t = endedTask(tasks.tasks, "discarded") ?? tasks.latest;
      tone = "neutral";
      icon = "trash";
      body = (
        <>
          <span>Discarded{t?.iterations.length ? ` · showing Try ${t.iterations.at(-1)!.n}, read-only` : ""}</span>
          {t && (
            <button type="button" className="work-banner__link" onClick={() => openTask(t.number)}>
              Thread #{t.number}
            </button>
          )}
        </>
      );
      break;
    }
    case "settled": {
      tone = "done";
      icon = "check-circle";
      body = (
        <>
          <span>Settled{page.settledAt ? ` on ${new Date(page.settledAt).toLocaleDateString()}` : ""}</span>
          <button type="button" className="work-banner__link" onClick={() => void settlePage(slug, page, false)}>
            Reopen
          </button>
        </>
      );
      break;
    }
    case "closed": {
      const ref = page.pr ?? page.issue;
      tone = "closed";
      icon = "x";
      body = (
        <>
          <span>{page.pr ? `PR #${page.pr.number} was closed without merging` : page.issue ? `Issue #${page.issue.number} is closed` : "Closed"}</span>
          {ref && (
            <a href={ref.url} target="_blank" rel="noreferrer noopener" className="work-banner__link">
              Open on GitHub
            </a>
          )}
        </>
      );
      break;
    }
    default:
      return null;
  }
  return (
    <div className={cx("work-banner", `work-banner--${tone}`)} role="status">
      <Icon name={icon} size={15} />
      {body}
    </div>
  );
}

// ---------------------------------------------------------------- phone

type ChangeTab = "issue" | "pr" | "git" | "files" | "t3";

/** Phones (and narrow desktops): Issue, PR, Git, Files and T3 in one sheet; on desktop it docks beside the board. */
function ChangeSheet({ slug, page, tasks, git }: { slug: string; page: Page; tasks: PageTasks; git: PageGit }) {
  const open = useWorkPanels((s) => s.change);
  const tabs: { id: ChangeTab; label: string }[] = [
    ...(page.issue ? [{ id: "issue" as const, label: "Issue" }] : []),
    ...(page.pr ? [{ id: "pr" as const, label: "PR" }] : []),
    { id: "git", label: "Git" },
    { id: "files", label: "Files" },
    { id: "t3", label: "T3" },
  ];
  const [tab, setTab] = useState<ChangeTab>(tabs[0].id);
  const shown = tabs.some((t) => t.id === tab) ? tab : tabs[0].id;
  return (
    <Sheet
      open={open}
      onClose={() => setChangeSheet(false)}
      title="Change"
      subtitle={page.title}
      height="full"
      width={520}
      modal={false}
      className="work-change"
      footer={
        <Button icon="layers" onClick={openScope} block>
          Edit scope
        </Button>
      }
    >
      <Tabs<ChangeTab> label="Change" value={shown} onChange={setTab} items={tabs} fill idPrefix="work-change" className="work-change__tabs" />
      <div id={`work-change-${shown}`} role="tabpanel" aria-labelledby={`work-change-tab-${shown}`} className="work-change__panel">
        {shown === "issue" && <IssueDetails slug={slug} page={page} />}
        {shown === "pr" && <PrDetails slug={slug} page={page} git={git} />}
        {shown === "git" && (
          <>
            <GitPanel page={page} git={git} live={tasks.live} />
            <div className="work-change__more">
              <Button
                size="sm"
                icon="git-commit"
                onClick={() => {
                  setChangeSheet(false);
                  setQuery({ panel: "git", comment: null });
                }}
              >
                Commits
              </Button>
            </div>
          </>
        )}
        {shown === "files" && <FilesBody slug={slug} page={page} />}
        {shown === "t3" && (
          <div className="work-change__t3">
            {!tasks.latest && <p className="work-change__note">No thread works on this yet.</p>}
            <T3Actions slug={slug} page={page} tasks={tasks} stacked />
            {tasks.tasks.length > 1 && (
              <ul className="work-change__tasks">
                {tasks.tasks.map((t) => (
                  <li key={t.id}>
                    <button
                      type="button"
                      className="work-change__task"
                      onClick={() => {
                        openTask(t.number);
                      }}
                    >
                      <span>
                        #{t.number} {t.title}
                      </span>
                      <TaskStateChip state={t.state} kind={t.kind} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}
