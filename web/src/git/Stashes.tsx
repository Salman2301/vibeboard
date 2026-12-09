// The Git tab's Stashes: the repo's real `git stash` (refs/stash is shared by every worktree of the repo, so entries
// from other branches are listed too, each with the branch it was made on and a mark on this checkout's own), a new
// stash (message, include untracked), and Apply / Pop / Drop by the entry's sha (Drop confirms; a list that moved
// under it answers stash_moved and is read again). A conflicting apply or pop shows git's output and keeps the entry.
import { useState } from "react";
import type { StashEntry } from "../../../src/shared/types";
import { api } from "../api";
import { openCode } from "../code/store";
import { Badge, Button, Checkbox, ConfirmDialog, ErrorState, Icon, IconButton, RelativeTime, SkeletonText, TextField, cx, plural } from "../ui";
import { useFetch } from "../work/data";
import { stashTitle, stashWhere } from "./model";
import { FilePath, ScreenChips, Section } from "./parts";
import type { GitWork } from "./state";

const KIND_LETTER: Record<StashEntry["files"][number]["kind"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R", untracked: "?" };

export function Stashes({ work }: { work: GitWork }) {
  const s = work.status!;
  return (
    <Section id="stashes" title="Stashes" count={s.stashes} defaultOpen={false}>
      {() => <StashBody work={work} />}
    </Section>
  );
}

function StashBody({ work }: { work: GitWork }) {
  const s = work.status!;
  const { slug, page } = work;
  const writable = s.checkout.writable;
  const [tick, setTick] = useState(0);
  const list = useFetch(s.stashes > 0 ? () => api.pageGitStashes(slug, page.id) : null, [slug, page.id, s.stashes, s.head, s.branch, tick]);
  const [message, setMessage] = useState("");
  const [untracked, setUntracked] = useState(false);
  const [drop, setDrop] = useState<StashEntry | null>(null);
  const busy = !!work.busy;
  const nothing = s.files.length === 0;
  const hasUntracked = s.files.some((f) => f.untracked);

  const push = async () => {
    const r = await work.act("stash", () => api.pageGitStash(slug, page.id, { message: message.trim() || undefined, untracked }), { error: "Couldn't stash", success: (v) => (v.ok ? "Stashed the changes" : null) });
    if (r?.ok) setMessage("");
  };
  const act = async (e: StashEntry, action: "apply" | "pop" | "drop") => {
    const title = stashTitle(e);
    const r = await work.act(`stash:${action}:${e.sha}`, () => api.pageGitStashAction(slug, page.id, e.sha, action, action === "drop" ? { confirm: true } : {}), {
      error: action === "apply" ? `Couldn't apply “${title}”` : action === "pop" ? `Couldn't pop “${title}”` : `Couldn't drop “${title}”`,
      success: (v) => (v.ok ? `${action === "apply" ? "Applied" : action === "pop" ? "Popped" : "Dropped"} “${title}”` : null),
    });
    // A pop or drop changes the count, which reads the list again; after an error (stash_moved, toasted) read it too.
    if (!r) setTick((n) => n + 1);
  };

  return (
    <div className="gtree-stash">
      {writable && (
        <form
          className="gtree-stash__new"
          onSubmit={(e) => {
            e.preventDefault();
            if (!nothing && !busy) void push();
          }}
        >
          <TextField size="sm" label="Stash message" hideLabel placeholder="What the stash holds (optional)" value={message} maxLength={500} onChange={(e) => setMessage(e.target.value)} disabled={busy} />
          <div className="gtree-stash__new-bar">
            <Checkbox label="Include untracked files" checked={untracked} disabled={busy || !hasUntracked} onChange={setUntracked} />
            <Button type="submit" size="sm" icon="inbox" disabled={nothing || (busy && work.busy !== "stash")} loading={work.busy === "stash"}>
              Stash
            </Button>
          </div>
          {nothing && <p className="gtree-note">Nothing to stash: the working tree is clean.</p>}
        </form>
      )}
      {s.stashes === 0 ? (
        <p className="gtree-clean">No stashes.</p>
      ) : !list.data ? (
        list.error ? (
          <ErrorState title="Couldn't list the stashes" error={list.error} onRetry={list.reload} size="compact" />
        ) : (
          <SkeletonText lines={3} className="gtree-diff__wait" />
        )
      ) : (
        <ul className="gtree-stash__list">
          {list.data.map((e) => (
            <StashRow key={e.sha} entry={e} detached={!s.branch} writable={writable} busy={busy} running={work.busy} onAct={(a) => (a === "drop" ? setDrop(e) : void act(e, a))} />
          ))}
          {s.stashes > list.data.length && <li className="gtree-note">{plural(s.stashes - list.data.length, "older entry", "older entries")} not listed: see git stash list.</li>}
        </ul>
      )}
      <p className="gtree-note">refs/stash is shared by every worktree of this repository: entries made on other branches show here too.</p>
      {drop && (
        <ConfirmDialog
          open
          danger
          title={`Drop “${stashTitle(drop)}”?`}
          confirmLabel="Drop"
          busy={work.busy === `stash:drop:${drop.sha}`}
          onClose={() => setDrop(null)}
          onConfirm={async () => {
            await act(drop, "drop");
            setDrop(null);
          }}
        >
          The stash {stashWhere(drop)} with {plural(drop.files.length + drop.omittedFiles, "file")} is deleted. git keeps its commit unreachable for a while (git fsck finds it), but vibeboard cannot bring it back.
        </ConfirmDialog>
      )}
    </div>
  );
}

function StashRow({ entry: e, detached, writable, busy, running, onAct }: { entry: StashEntry; detached: boolean; writable: boolean; busy: boolean; running: string | null; onAct: (action: "apply" | "pop" | "drop") => void }) {
  const [open, setOpen] = useState(false);
  const count = e.files.length + e.omittedFiles;
  const doing = (a: string) => running === `stash:${a}:${e.sha}`;
  return (
    <li className={cx("gtree-stash__item", open && "is-open")}>
      <button type="button" className="gtree-stash__row" aria-expanded={open} onClick={() => setOpen(!open)} title={e.message}>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={12} className="gtree-cfile__chev" />
        <span className="gtree-stash__title">{stashTitle(e)}</span>
        {e.mine && (
          <Badge tone="done" title={detached ? "Made detached at the commit checked out here" : "Made on the branch checked out here"}>
            {detached ? "this commit" : "this branch"}
          </Badge>
        )}
      </button>
      <p className="gtree-stash__meta">
        <span className="mono">{e.branch ?? "detached"}</span>
        <RelativeTime date={e.createdAt} />
        <span>{plural(count, "file")}</span>
        {e.screens.length > 0 && <span>{plural(e.screens.length, "screen")}</span>}
      </p>
      {writable && (
        <div className="gtree-stash__acts">
          <Button size="sm" variant="ghost" disabled={busy} loading={doing("apply")} onClick={() => onAct("apply")} aria-label={`Apply “${stashTitle(e)}” (the entry stays)`}>
            Apply
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} loading={doing("pop")} onClick={() => onAct("pop")} aria-label={`Pop “${stashTitle(e)}” (apply, then drop it)`}>
            Pop
          </Button>
          <Button size="sm" variant="ghost" className="gtree-danger" disabled={busy} loading={doing("drop")} onClick={() => onAct("drop")} aria-label={`Drop “${stashTitle(e)}”`}>
            Drop
          </Button>
        </div>
      )}
      {open && (
        <div className="gtree-stash__files">
          <ul className="gtree-files">
            {e.files.map((f) => (
              <li key={`${f.kind}:${f.path}`} className="gtree-file">
                <span className={cx("gtree-st", `gtree-st--${f.kind === "untracked" ? "untracked" : f.kind}`)} title={f.kind}>
                  {KIND_LETTER[f.kind]}
                </span>
                <FilePath path={f.path} />
                <IconButton
                  icon="code"
                  size="sm"
                  className="gtree-file__open"
                  label={f.kind === "deleted" ? `${f.path} was deleted in this stash` : "Open the current file in the code viewer"}
                  disabled={f.kind === "deleted"}
                  onClick={() => openCode({ path: f.path })}
                />
              </li>
            ))}
          </ul>
          {e.omittedFiles > 0 && <p className="gtree-note">and {plural(e.omittedFiles, "more file")}</p>}
          <ScreenChips ids={e.screens} label="Touches" />
        </div>
      )}
    </li>
  );
}
