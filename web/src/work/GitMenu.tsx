// The branch chip of a work page and its Git panel: where the page's code lives (the live task's
// worktree, the page's own worktree, or a ref nobody has checked out), how far it is from the base,
// and Update / Fetch / Stash / Unstash. Stashes are vibeboard's own refs, never `git stash` (§8.1).
import { useState } from "react";
import type { Page, PageGitAction, Task } from "../../../src/shared/types";
import { Button, Callout, ConfirmDialog, CopyButton, ErrorState, Icon, Popover, RelativeTime, SkeletonText, Spinner, cx, plural, type IconName } from "../ui";
import { ltr, type PageGit } from "./data";
import "./work.css";

export interface GitProps {
  page: Page;
  git: PageGit;
  /** The page's live task (its worktree is where Stash works). */
  live: Task | null;
}

/** What the branch chip and the panel call the page's code. */
export function branchLabel(page: Page, git: PageGit): string {
  return git.info?.branch ?? page.branch ?? (page.pr ? `PR #${page.pr.number} head` : "No branch yet");
}

export function GitChip(props: GitProps) {
  const { page, git } = props;
  const info = git.info;
  const dirty = info?.dirty.length ?? 0;
  const label = branchLabel(page, git);
  return (
    <Popover
      placement="bottom-end"
      width={380}
      maxHeight="min(80vh, 640px)"
      title="Git"
      trigger={(p, { open }) => (
        <button
          {...p}
          type="button"
          className={cx("work-chip work-chip--branch", dirty > 0 && "work-chip--dirty", open && "is-pressed")}
          aria-label={`Branch ${label}${info ? `: ${info.ahead} ahead, ${info.behind} behind ${info.base}${dirty ? `, ${plural(dirty, "uncommitted file")}` : ""}` : ""}`}
        >
          <Icon name="git-branch" size={14} />
          <span className={cx("work-chip__branch", !info?.branch && !page.branch && !page.pr && "is-none")}>{label}</span>
          {info && (info.ahead > 0 || info.behind > 0) && (
            <span className="work-chip__counts" aria-hidden="true">
              {info.ahead > 0 && <span>↑{info.ahead}</span>}
              {info.behind > 0 && <span>↓{info.behind}</span>}
            </span>
          )}
          {dirty > 0 && (
            <span className="work-chip__n" aria-hidden="true">
              {dirty}
            </span>
          )}
          <Icon name="chevron-down" size={12} className="work-chip__chev" />
        </button>
      )}
    >
      <GitPanel {...props} />
    </Popover>
  );
}

interface Act {
  id: PageGitAction;
  icon: IconName;
  label: string;
  hint: string;
  /** Why it can't run; null = it can. */
  off: string | null;
  success: string;
}

export function GitPanel({ page, git, live }: GitProps) {
  const [busy, setBusy] = useState<PageGitAction | null>(null);
  const [confirmStash, setConfirmStash] = useState(false);
  const info = git.info;
  if (!info) {
    return (
      <div className="work-git">
        {git.error ? <ErrorState title="Couldn't read the page's git" error={git.error} onRetry={git.reload} size="compact" /> : <SkeletonText lines={4} />}
      </div>
    );
  }

  const run = async (what: PageGitAction, success: string) => {
    setBusy(what);
    await git.run(what, { success });
    setBusy(null);
  };

  const task = info.owner === "task" ? live : null;
  const where =
    info.owner === "task"
      ? task
        ? `Thread #${task.number}'s worktree`
        : "The thread's worktree"
      : info.owner === "page"
        ? "This page's worktree"
        : info.head
          ? "Not checked out (read from git)"
          : null;
  const dirty = info.dirty.length;
  const latest = info.stashes[0] ?? null;
  const fetched = [info.base, page.branch && page.branch !== info.base && !page.branch.startsWith("vibeboard/") ? page.branch : null, page.pr ? `PR #${page.pr.number}` : null].filter((x): x is string => !!x);
  const fetchWhat = fetched.length > 1 ? `${fetched.slice(0, -1).join(", ")} and ${fetched.at(-1)}` : fetched[0];

  const acts: Act[] = [
    {
      id: "update",
      icon: "refresh",
      label: "Update",
      hint:
        info.owner === "task"
          ? `Asks task #${task?.number ?? "?"} to rebase its latest try onto ${info.base}`
          : page.pr
            ? `Fetches PR #${page.pr.number} and moves this page's worktree to its new head`
            : `Fetches ${page.branch ?? "the branch"} and moves this page's worktree to its new tip`,
      off:
        info.owner === "task"
          ? task && task.iterations.length === 0
            ? `Thread #${task.number} has no try to rebase yet`
            : null
          : info.owner === "page" || page.pr
            ? null
            : "No worktree or pull request to update yet",
      success: info.owner === "task" ? "Asked the agent to rebase" : "Updated",
    },
    {
      id: "fetch",
      icon: "arrow-left",
      label: "Fetch",
      hint: `Fetches ${fetchWhat} from origin. No local branch moves.`,
      off: null,
      success: "Fetched",
    },
    {
      id: "stash",
      icon: "inbox",
      label: "Stash changes",
      hint: `Parks ${plural(dirty, "uncommitted file")} in a vibeboard stash and resets the worktree${info.threadWorking ? ". Stops the agent first" : ""}`,
      off: info.canStash
        ? null
        : info.owner !== "task"
          ? "Only a thread's worktree can be stashed"
          : dirty === 0
            ? "No uncommitted changes"
            : "Only worktrees vibeboard launched, while the thread is idle or waiting for you",
      success: "Stashed",
    },
    {
      id: "unstash",
      icon: "undo",
      label: "Unstash",
      hint: latest ? `Restores ${latest.message || "the newest stash"} as uncommitted changes` : "Restores the newest stash",
      off: !latest ? "No stash on this page" : info.owner !== "task" ? "Needs the task's worktree" : dirty > 0 ? "Stash or discard the current changes first" : null,
      success: "Restored the stash",
    },
  ];

  return (
    <div className="work-git">
      <header className="work-git__head">
        <div className="work-git__branch">
          <Icon name="git-branch" size={15} />
          <span className="mono">{branchLabel(page, git)}</span>
          <Icon name="arrow-right" size={13} className="muted" />
          <span className="mono muted">{info.base}</span>
        </div>
        <p className="work-git__facts">
          {info.head ? (
            <>
              {info.ahead} ahead · {info.behind} behind {info.base}
              {dirty > 0 && <> · {plural(dirty, "uncommitted file")}</>}
            </>
          ) : (
            "No code yet: link a branch or a pull request, or work on this in T3."
          )}
        </p>
        {where && (
          <div className="work-git__where">
            <span>{where}</span>
            {info.checkout && (
              <>
                <span className="work-git__path mono" title={info.checkout}>
                  {ltr(info.checkout)}
                </span>
                <CopyButton text={info.checkout} label="Copy path" />
              </>
            )}
          </div>
        )}
      </header>

      {/* Only after this page's PR merged on GitHub (§8.7): otherwise it would move a base branch the page never changed. */}
      {info.baseBehindRemote > 0 && (page.status === "merged" || page.pr?.state === "merged") && (
        <Callout
          tone="info"
          icon="git-merge"
          title={`Local ${info.base} is ${info.baseBehindRemote} behind origin`}
          className="work-git__ff"
          actions={
            <Button size="sm" icon="git-merge" loading={busy === "ff-base"} disabled={busy !== null && busy !== "ff-base"} onClick={() => void run("ff-base", `Fast-forwarded ${info.base}`)}>
              Fast-forward {info.base}
            </Button>
          }
        />
      )}

      <div className="work-acts" role="group" aria-label="Git actions">
        {acts.map((a) => (
          <button
            key={a.id}
            type="button"
            className="work-act"
            disabled={a.off !== null || busy !== null}
            onClick={() => {
              if (a.id === "stash" && info.threadWorking) setConfirmStash(true);
              else void run(a.id, a.success);
            }}
          >
            <span className="work-act__icon" aria-hidden="true">
              {busy === a.id ? <Spinner size={14} /> : <Icon name={a.icon} size={15} />}
            </span>
            <span className="work-act__text">
              <span className="work-act__label">{a.label}</span>
              <span className="work-act__hint">{a.off ?? a.hint}</span>
            </span>
          </button>
        ))}
      </div>

      {info.stashes.length > 0 && (
        <section className="work-git__stashes" aria-label="Stashes">
          <h4 className="work-label">Stashes</h4>
          <ul>
            {info.stashes.map((s) => (
              <li key={s.ref}>
                <Icon name="inbox" size={13} />
                <span className="work-git__stash-msg">{s.message || s.ref}</span>
                {s.createdAt && <RelativeTime date={s.createdAt} className="muted" />}
              </li>
            ))}
          </ul>
        </section>
      )}

      <p className="work-git__note">
        vibeboard stashes live in <span className="mono">refs/vibeboard/pages/…/stash</span>, never in <span className="mono">git stash</span>: your own <span className="mono">git stash list</span> stays yours.
      </p>

      <ConfirmDialog
        open={confirmStash}
        onClose={() => setConfirmStash(false)}
        title="Stop the agent and stash?"
        confirmLabel="Stop and stash"
        busy={busy === "stash"}
        onConfirm={async () => {
          await run("stash", "Stashed");
          setConfirmStash(false);
        }}
      >
        {task ? `Thread #${task.number}` : "The agent"} is working. Stash stops it, parks {plural(dirty, "uncommitted file")} in a vibeboard stash and resets its worktree. The thread stays on hold until you unstash.
      </ConfirmDialog>
    </div>
  );
}
