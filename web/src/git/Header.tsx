// The Git tab's head: the checkout's branch (a switcher in a writable checkout: find, switch, create from HEAD), whose
// checkout it is (main checkout, your worktree, Task #12 · read-only), where it stands against its upstream and the
// base, and Refresh, Fetch, Pull and Push. Pull shows whenever the branch has an upstream and only fast-forwards: a
// pull that cannot is explained by PullRecovery.tsx; a branch without an upstream offers "Track origin/<branch>" when
// that branch exists; a thread fixing the checkout is named under the branch. Push shows only with Settings → Git → Allow pushing from the board (and a push policy other than
// Never), confirms first with the policy Ask, and is never forced.
import { useState } from "react";
import type { BranchEntry } from "../../../src/shared/types";
import { api } from "../api";
import { gitApi } from "../api/git";
import { Link, paths } from "../router";
import { Badge, Button, ConfirmDialog, EmptyState, ErrorState, Icon, IconButton, Popover, RelativeTime, SkeletonText, TextField, cx, plural, shortSha, toast } from "../ui";
import { loadPageGit, useFetch } from "../work/data";
import { branchByName, branchElsewhere, branchTrack, checkoutTitle, filterBranches, newBranchName, pullWasNoop, pushState } from "./model";
import type { GitWork } from "./state";

/** The head of the Git tab for a page with a checkout (GitPanels.tsx shows the commit graph's own head otherwise). */
export function GitHead({ work, refreshing, onRefresh }: { work: GitWork; refreshing: boolean; onRefresh: () => void }) {
  const s = work.status!;
  const { slug, page } = work;
  const who = checkoutTitle(s.checkout);
  const push = pushState(s);
  const [confirmPush, setConfirmPush] = useState(false);
  const label = s.branch ?? (s.head ? `${shortSha(s.head)} (detached)` : "No commit yet");
  const other = !!work.busy;

  const fetchOrigin = async () => {
    const done = await work.act("fetch", () => api.pageGitAction(slug, page.id, "fetch"), { error: "Couldn't fetch", success: "Fetched from origin", result: () => null });
    if (!done) return;
    // The upstream may have moved: its position and the graph's remote commits (and a work page's branch chip).
    onRefresh();
    if (page.kind === "work") void loadPageGit(slug, page.id);
  };
  const doPull = async () => {
    const done = await work.act("pull", () => api.pageGitPull(slug, page.id), {
      error: "The pull was refused",
      success: (r) => (r.ok && !pullWasNoop(r.output) ? `Pulled ${s.upstream ?? "the upstream"} into ${s.branch}` : null),
      keepOutput: true,
    });
    if (!done) return;
    // Nothing to pull is not news: a neutral toast, and no output block.
    if (done.ok && pullWasNoop(done.output)) {
      work.clearOutput();
      toast.info("Already up to date");
    }
    // HEAD moved: the commit graph (and a work page's branch chip) follow.
    onRefresh();
    if (page.kind === "work") void loadPageGit(slug, page.id);
  };
  const canPull = s.checkout.writable && !!s.branch && !!s.upstream;
  // A branch with no upstream: offer to track origin/<branch> when that branch is there.
  const needsTrack = s.checkout.writable && !!s.branch && !s.upstream;
  const remotes = useFetch(needsTrack ? () => api.pageGitBranches(slug, page.id) : null, [slug, page.id, needsTrack, s.branch, s.head]);
  const trackable = needsTrack && !!remotes.data?.remote.some((b) => b.name === `origin/${s.branch}`);
  const track = () => work.act("upstream", () => gitApi.upstream(slug, page.id, `origin/${s.branch}`), { error: "Couldn't track the branch", success: (r) => (r.ok ? `${s.branch} tracks origin/${s.branch}` : null) });
  const doPush = (confirm: boolean) =>
    work.act("push", () => api.pageGitPush(slug, page.id, confirm ? { confirm: true } : {}), {
      error: "The push was refused",
      success: (r) => (r.ok ? `Pushed ${s.branch}` : null),
      keepOutput: true,
      onError: (err) => {
        // The policy turned to Ask since the panel loaded.
        if (err.code !== "confirm_required") return false;
        setConfirmPush(true);
        return true;
      },
    });

  return (
    <>
      <div className="gtree-head">
        <div className="side-panel__title gtree-head__branch" title={s.branch ?? undefined}>
          {s.checkout.writable ? (
            <BranchSwitcher work={work} label={label} />
          ) : (
            <>
              <Icon name="git-branch" size={15} />
              <span className="mono">{label}</span>
            </>
          )}
        </div>
        <div className="side-panel__sub gtree-head__sub">
          <Badge tone={who.tone} icon={who.readOnly ? "lock" : undefined} title={s.checkout.path ?? undefined}>
            {who.title}
          </Badge>{" "}
          {s.upstream ? (
            <>
              tracks <span className="mono">{s.upstream}</span>
            </>
          ) : s.branch ? (
            "no upstream"
          ) : null}
          {(s.upstream || s.branch) && " · "}base <span className="mono">{s.base}</span>
        </div>
        {s.fixThread && (
          <div className="gtree-head__fix">
            <Link to={paths.thread(slug, s.fixThread.number)}>Thread #{s.fixThread.number} is fixing this</Link>
          </div>
        )}
        {((s.ahead ?? 0) > 0 || (s.behind ?? 0) > 0 || s.aheadBase > 0 || s.behindBase > 0) && (
          <div className="gtree-head__chips">
            {(s.ahead ?? 0) > 0 && (
              <Badge
                tone="needs"
                title={`${plural(s.ahead ?? 0, "commit")} ${s.upstream ?? "the upstream"} lacks${push.show ? "" : ". To push from the board, turn on Settings → Git → Allow pushing from the board."}`}
              >
                ↑{s.ahead} to push
              </Badge>
            )}
            {(s.behind ?? 0) > 0 && (
              <Badge tone="agent" title={`${plural(s.behind ?? 0, "commit")} on ${s.upstream ?? "the upstream"} this branch lacks`}>
                ↓{s.behind} to pull
              </Badge>
            )}
            {s.aheadBase > 0 && <Badge title={`${plural(s.aheadBase, "commit")} ${s.base} lacks`}>{s.aheadBase} ahead of {s.base}</Badge>}
            {s.behindBase > 0 && <Badge title={`${plural(s.behindBase, "commit")} on ${s.base} this branch lacks`}>{s.behindBase} behind {s.base}</Badge>}
          </div>
        )}
      </div>
      <div className="gtree-head__acts">
        <IconButton icon="refresh" label="Refresh" size="sm" loading={refreshing} onClick={onRefresh} />
        <Button size="sm" variant="ghost" icon="arrow-left" title="Fetch from origin (no local branch moves)" loading={work.busy === "fetch"} disabled={other && work.busy !== "fetch"} onClick={() => void fetchOrigin()}>
          Fetch
        </Button>
        {canPull && (
          <Button
            size="sm"
            variant="ghost"
            icon="git-merge"
            title={(s.behind ?? 0) > 0 ? `Pull ${plural(s.behind ?? 0, "commit")} from ${s.upstream} (fast-forward only: never a merge or a rebase)` : `Pull from ${s.upstream} (fast-forward only)`}
            loading={work.busy === "pull"}
            disabled={other && work.busy !== "pull"}
            onClick={() => void doPull()}
          >
            Pull
          </Button>
        )}
        {trackable && (
          <Button size="sm" variant="ghost" icon="git-branch" title={`Make ${s.branch} track origin/${s.branch}`} loading={work.busy === "upstream"} disabled={other && work.busy !== "upstream"} onClick={() => void track()}>
            Track origin/{s.branch}
          </Button>
        )}
        {push.show && (
          <Button
            size="sm"
            variant="ghost"
            icon="arrow-up-right"
            title={push.off ?? `Push ${s.branch}${s.upstream ? ` to ${s.upstream}` : " to origin"}`}
            loading={work.busy === "push"}
            disabled={!!push.off || (other && work.busy !== "push")}
            onClick={() => (push.confirm ? setConfirmPush(true) : void doPush(false))}
          >
            Push
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={confirmPush}
        onClose={() => setConfirmPush(false)}
        title={`Push ${s.branch ?? "the branch"}?`}
        confirmLabel="Push"
        busy={work.busy === "push"}
        onConfirm={async () => {
          await doPush(true);
          setConfirmPush(false);
        }}
      >
        {s.upstream ? `${plural(s.ahead ?? 0, "commit")} go${(s.ahead ?? 0) === 1 ? "es" : ""} to ${s.upstream}.` : `${s.branch} goes to origin and tracks it from then on.`} Never forced: when the remote has
        commits this branch lacks, git refuses (pull them first).
      </ConfirmDialog>
    </>
  );
}

// ---------------------------------------------------------------- branch switcher

function BranchSwitcher({ work, label }: { work: GitWork; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      placement="bottom-start"
      width={340}
      maxHeight="min(70vh, 520px)"
      title="Switch branch"
      trigger={(p, st) => (
        <button {...p} type="button" className={cx("gtree-branch-btn", st.open && "is-open")} aria-label={`Branch ${label}: switch or create a branch`}>
          <Icon name="git-branch" size={15} />
          <span className="mono">{label}</span>
          <Icon name="chevron-down" size={12} className="gtree-branch-btn__chev" />
        </button>
      )}
    >
      {(close) => <BranchPicker work={work} close={close} />}
    </Popover>
  );
}

function BranchPicker({ work, close }: { work: GitWork; close: () => void }) {
  const { slug, page } = work;
  const res = useFetch(() => api.pageGitBranches(slug, page.id), [slug, page.id, work.status?.head, work.status?.branch]);
  const [q, setQ] = useState("");
  const list = res.data;
  const shown = list ? filterBranches(list, q) : null;
  const create = list ? newBranchName(q, list) : null;
  const busy = !!work.busy;

  const switchTo = async (name: string) => {
    close();
    await work.act("switch", () => api.pageGitSwitch(slug, page.id, name), { error: `Couldn't switch to ${name}`, success: (r) => (r.ok ? `Switched to ${name}` : null) });
  };
  const createBranch = async (name: string, andSwitch: boolean) => {
    close();
    await work.act("branch", () => api.pageGitCreateBranch(slug, page.id, { name, switch: andSwitch }), {
      error: `Couldn't create ${name}`,
      success: (r) => (r.ok ? (andSwitch ? `On the new branch ${name}` : `Created ${name}`) : null),
    });
  };

  const group = (title: string, items: BranchEntry[]) =>
    items.length > 0 && (
      <section className="gtree-branches__group" aria-label={title}>
        <h4 className="gtree-label">
          {title} <span className="gtree-label__n">{items.length}</span>
        </h4>
        <ul className="gtree-branches__list">
          {items.map((b) => {
            const elsewhere = branchElsewhere(b);
            const track = branchTrack(b);
            return (
              <li key={b.ref}>
                <button
                  type="button"
                  className={cx("gtree-branch", b.current && "is-current")}
                  disabled={b.current || !!elsewhere || busy}
                  aria-current={b.current || undefined}
                  title={b.current ? `${b.name} is checked out here` : elsewhere ? `${b.name} is ${elsewhere}: open that worktree's board` : `Switch to ${b.name} (your edits come along)`}
                  onClick={() => void switchTo(b.name)}
                >
                  <span className="gtree-branch__mark" aria-hidden="true">
                    {b.current && <Icon name="check" size={13} />}
                  </span>
                  <span className="gtree-branch__name mono">{b.name}</span>
                  {track && <span className={cx("gtree-branch__track", b.gone && "is-gone")}>{track}</span>}
                  {elsewhere && <span className="gtree-branch__where">{elsewhere}</span>}
                  <RelativeTime date={b.date} className="gtree-branch__time" />
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    );

  return (
    <div className="gtree-branches">
      <TextField
        size="sm"
        icon="search"
        label="Find or create a branch"
        hideLabel
        placeholder="Find or create a branch"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || !shown) return;
          // A remote branch by its short name too: switching to it tracks it (newBranchName offers no new one then).
          const exact = branchByName(shown, q);
          if (exact && !exact.current && !branchElsewhere(exact)) void switchTo(exact.name);
          else if (create && !exact) void createBranch(create, true);
        }}
      />
      {!list ? (
        res.error ? (
          <ErrorState title="Couldn't list the branches" error={res.error} onRetry={res.reload} size="compact" />
        ) : (
          <SkeletonText lines={5} className="gtree-branches__wait" />
        )
      ) : (
        <div className="gtree-branches__body">
          {list.detached && list.head && <p className="gtree-note">HEAD is detached at {shortSha(list.head)}: switch to a branch, or create one here.</p>}
          {group("Local", shown!.local)}
          {group("Remote", shown!.remote)}
          {create && (
            <div className="gtree-branches__new">
              <p>
                New branch <span className="mono">{create}</span> from {list.current ?? (list.head ? shortSha(list.head) : "HEAD")}
              </p>
              <div className="gtree-branches__new-acts">
                <Button size="sm" variant="primary" icon="git-branch" disabled={busy} onClick={() => void createBranch(create, true)}>
                  Create and switch
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void createBranch(create, false)}>
                  Create only
                </Button>
              </div>
            </div>
          )}
          {!shown!.local.length && !shown!.remote.length && !create && (
            <EmptyState icon="git-branch" title={q.trim() ? "No branch matches" : "No branches yet"} size="compact">
              {q.trim() ? "Type a new name to create it from HEAD." : "Make a first commit, then create branches here."}
            </EmptyState>
          )}
        </div>
      )}
    </div>
  );
}
