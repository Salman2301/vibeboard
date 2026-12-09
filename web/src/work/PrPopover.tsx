// The PR chip of a work page and what it opens: state, checks, review, mergeability, +/-, and the
// GitHub actions (T3's PR service, else gh): Merge PR on GitHub (confirmed, with a merge method),
// Mark ready, Update branch. After a merge, the local base branch is behind origin: Fast-forward it
// (§8.7). "Apply locally" is the task's Apply, in the task drawer.
import { useState } from "react";
import type { Page, PrAction, PrDetail } from "../../../src/shared/types";
import { api } from "../api";
import { readLocal, writeLocal } from "../board/model";
import { action } from "../state";
import { Badge, Button, Callout, Dialog, DiffStat, ErrorState, Icon, Popover, Segmented, SkeletonText, cx, plural, type IconName, type Tone } from "../ui";
import { useFetch, type PageGit } from "./data";
import "./work.css";

type MergeMethod = "merge" | "squash" | "rebase";
const METHOD_KEY = "vibeboard:merge-method";

const STATE: Record<PrDetail["state"] | "draft", { label: string; tone: Tone; icon: IconName }> = {
  open: { label: "Open", tone: "done", icon: "pull-request" },
  draft: { label: "Draft", tone: "neutral", icon: "pull-request" },
  merged: { label: "Merged", tone: "try", icon: "git-merge" },
  closed: { label: "Closed", tone: "error", icon: "x" },
};

/** gh's and T3's words ("changes-requested", "CONFLICTING"…) as a sentence. */
const REVIEW: Record<string, string> = {
  approved: "Approved",
  "changes-requested": "Changes requested",
  "review-required": "Review required",
};
const MERGEABLE: Record<string, { label: string; tone: Tone }> = {
  mergeable: { label: "No conflicts with the base", tone: "done" },
  conflicting: { label: "Conflicts with the base", tone: "error" },
  unknown: { label: "GitHub is still checking for conflicts", tone: "neutral" },
};
const norm = (v: string | null): string | null => (v ? v.toLowerCase().replace(/[_\s]+/g, "-") : null);
const sentence = (v: string): string => (v.charAt(0).toUpperCase() + v.slice(1)).replace(/-/g, " ");

const CHECK_ICON: Record<string, { icon: IconName; cls: string }> = {
  success: { icon: "check-circle", cls: "is-pass" },
  failure: { icon: "error", cls: "is-fail" },
  "action-required": { icon: "warning", cls: "is-fail" },
  cancelled: { icon: "x", cls: "is-skip" },
  skipped: { icon: "minus", cls: "is-skip" },
  neutral: { icon: "minus", cls: "is-skip" },
  pending: { icon: "clock", cls: "is-pending" },
};

export function PrDetails({ slug, page, git }: { slug: string; page: Page; git: PageGit }) {
  const res = useFetch(() => api.pagePr(slug, page.id), [slug, page.id]);
  const [busy, setBusy] = useState<PrAction | "ff-base" | "fetch" | null>(null);
  const [merging, setMerging] = useState(false);
  const [method, setMethod] = useState<MergeMethod>(() => readLocal<MergeMethod>(METHOD_KEY, "merge"));
  // After a merge (or Fetch here): whether origin was fetched, so "your local base has it" is known, not assumed.
  const [fetched, setFetched] = useState<boolean | null>(null);
  const ref = page.pr;
  if (res.loading) return <div className="work-pop"><SkeletonText lines={6} /></div>;
  if (res.error && !res.data) return <div className="work-pop"><ErrorState title="Couldn't read the pull request" error={res.error} onRetry={res.reload} size="compact" /></div>;
  const pr = res.data;

  const run = async (what: PrAction, success: string, mergeMethod?: MergeMethod) => {
    setBusy(what);
    const next = await action(() => api.pagePrAction(slug, page.id, what, mergeMethod), { success, error: "GitHub said no" });
    if (next) res.set(next);
    // A merge leaves the local base behind origin: fetch, so the panel can offer the fast-forward.
    if (next?.state === "merged") setFetched(!!(await git.run("fetch")));
    setBusy(null);
    return next;
  };

  if (!pr) {
    return (
      <div className="work-pop">
        <p className="work-pop__empty">The details need T3 Code or the GitHub CLI (gh) signed in on this machine.</p>
        {ref && <GithubLink url={ref.url} />}
      </div>
    );
  }

  const st = STATE[pr.state === "open" && pr.draft ? "draft" : pr.state];
  const review = norm(pr.reviewDecision);
  const mergeable = norm(pr.mergeable);
  const failing = pr.checks.items.filter((c) => CHECK_ICON[c.status]?.cls === "is-fail").length;
  const pending = pr.checks.items.filter((c) => (CHECK_ICON[c.status]?.cls ?? "is-pending") === "is-pending").length;
  const base = pr.baseBranch ?? git.info?.base ?? "the base";
  // What may stop the merge, for the confirm dialog.
  const warnings = [
    failing > 0 && `${plural(failing, "check")} failing`,
    pending > 0 && `${plural(pending, "check")} pending`,
    mergeable === "conflicting" && "conflicts with the base",
    review && review !== "approved" && (REVIEW[review] ?? sentence(review)).toLowerCase(),
  ].filter((w): w is string => !!w);
  const behind = git.info?.baseBehindRemote ?? 0;

  return (
    <div className="work-pop">
      <header className="work-pop__head">
        <h3 className="work-pop__title">
          <span className="work-pop__num">#{pr.number}</span> {pr.title}
        </h3>
        <div className="work-pop__chips">
          <Badge tone={st.tone} icon={st.icon}>
            {st.label}
          </Badge>
          {pr.headBranch && (
            <span className="work-pop__branches mono">
              {pr.headBranch} <Icon name="arrow-right" size={12} /> {pr.baseBranch ?? "?"}
            </span>
          )}
        </div>
        {(pr.additions !== null || pr.changedFiles !== null) && (
          <p className="work-pop__meta">
            {pr.changedFiles !== null && <>{plural(pr.changedFiles, "file")} </>}
            {pr.additions !== null && <DiffStat additions={pr.additions} deletions={pr.deletions ?? 0} />}
          </p>
        )}
      </header>

      <dl className="work-facts">
        <div>
          <dt>Checks</dt>
          <dd>
            {pr.checks.items.length === 0
              ? "None reported"
              : failing
                ? `${failing} failing of ${pr.checks.items.length}`
                : pending
                  ? `${pending} pending of ${pr.checks.items.length}`
                  : `All ${pr.checks.items.length} passing`}
          </dd>
        </div>
        <div>
          <dt>Review</dt>
          <dd>{review ? (REVIEW[review] ?? sentence(review)) : "No review decision"}</dd>
        </div>
        {pr.state === "open" && (
          <div>
            <dt>Merge</dt>
            <dd className={cx(mergeable === "conflicting" && "work-facts__bad")}>{mergeable ? (MERGEABLE[mergeable]?.label ?? sentence(mergeable)) : "Unknown"}</dd>
          </div>
        )}
      </dl>

      {pr.checks.items.length > 0 && (
        <ul className="work-checks" aria-label="Checks">
          {pr.checks.items.map((c, i) => {
            const meta = CHECK_ICON[c.status] ?? CHECK_ICON.pending;
            return (
              <li key={`${c.name}-${i}`} className={cx("work-check", meta.cls)}>
                <Icon name={meta.icon} size={14} />
                <span className="work-check__name" title={c.name}>
                  {c.name}
                </span>
                <span className="work-check__status">{sentence(c.status)}</span>
                {c.url && (
                  <a href={c.url} target="_blank" rel="noreferrer noopener" className="work-check__link" aria-label={`Open ${c.name}`}>
                    <Icon name="arrow-up-right" size={13} />
                  </a>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {pr.state === "merged" && (
        <Callout
          tone={behind > 0 || !fetched ? "info" : "success"}
          icon="git-merge"
          title={behind > 0 ? `Merged on GitHub · local ${base} is ${behind} behind origin` : "Merged on GitHub"}
          actions={
            behind > 0 ? (
              <Button
                size="sm"
                icon="git-merge"
                loading={busy === "ff-base"}
                onClick={async () => {
                  setBusy("ff-base");
                  await git.run("ff-base", { success: `Fast-forwarded ${base}` });
                  setBusy(null);
                }}
              >
                Fast-forward {base}
              </Button>
            ) : !fetched ? (
              <Button
                size="sm"
                icon="refresh"
                loading={busy === "fetch"}
                onClick={async () => {
                  setBusy("fetch");
                  setFetched(!!(await git.run("fetch")));
                  setBusy(null);
                }}
              >
                Fetch
              </Button>
            ) : undefined
          }
        >
          {behind > 0
            ? `Your ${base} doesn't have the merge yet. Fast-forwarding never touches local edits: git refuses instead.`
            : fetched
              ? `Your local ${base} has it too.`
              : `Fetch origin to see whether your local ${base} has it.`}
        </Callout>
      )}

      {pr.state === "open" && (
        <footer className="work-pop__actions">
          {pr.draft && (
            <Button size="sm" icon="check" loading={busy === "ready"} disabled={busy !== null} onClick={() => void run("ready", "Marked ready for review")}>
              Mark ready
            </Button>
          )}
          <Button size="sm" icon="refresh" loading={busy === "update-branch"} disabled={busy !== null} onClick={() => void run("update-branch", "Updated the PR branch")} title={`Merge ${base} into the PR branch on GitHub`}>
            Update branch
          </Button>
          <Button
            size="sm"
            variant="primary"
            icon="git-merge"
            disabled={busy !== null || !pr.canMerge || pr.draft}
            title={!pr.canMerge ? "Needs T3 with source-control access, or the GitHub CLI (gh)" : pr.draft ? "Mark it ready first" : undefined}
            onClick={() => setMerging(true)}
          >
            Merge PR on GitHub
          </Button>
        </footer>
      )}
      {pr.state === "open" && !pr.canMerge && <p className="work-pop__hint">Merging needs T3 with source-control access, or the GitHub CLI (gh) signed in.</p>}

      <GithubLink url={pr.url} />

      <Dialog
        open={merging}
        onClose={() => setMerging(false)}
        dismissible={busy !== "merge"}
        title={`Merge PR #${pr.number} on GitHub?`}
        icon="git-merge"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setMerging(false)} disabled={busy === "merge"}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon="git-merge"
              loading={busy === "merge"}
              data-autofocus
              onClick={async () => {
                writeLocal(METHOD_KEY, method);
                const next = await run("merge", `Merged PR #${pr.number}`, method);
                if (next) setMerging(false);
              }}
            >
              Merge on GitHub
            </Button>
          </>
        }
      >
        <div className="work-merge">
          <p>
            Merges <span className="mono">{pr.headBranch ?? "the PR branch"}</span> into <span className="mono">{base}</span> on GitHub{pr.source === "t3" ? " through T3" : " with gh"}. Your local {base} moves only when you fast-forward it.
          </p>
          <Segmented<MergeMethod>
            label="Merge method"
            value={method}
            onChange={setMethod}
            size="sm"
            items={[
              { id: "merge", label: "Merge commit" },
              { id: "squash", label: "Squash" },
              { id: "rebase", label: "Rebase" },
            ]}
          />
          {warnings.length > 0 && (
            <Callout tone="warning" icon="warning" title="GitHub may refuse">
              {sentence(warnings.join(", "))}.
            </Callout>
          )}
        </div>
      </Dialog>
    </div>
  );
}

function GithubLink({ url }: { url: string }) {
  return (
    <footer className="work-pop__foot">
      <a className="btn btn--ghost btn--sm" href={url} target="_blank" rel="noreferrer noopener">
        <span className="btn__label">Open on GitHub</span>
        <Icon name="arrow-up-right" size={14} className="btn__icon" />
      </a>
    </footer>
  );
}

/** "3/5 checks passing" (PullRequestInfo.checks) → the chip's dot: all passing, or not (failing or pending). */
function checksTone(checks: string | null): "pass" | "partial" | null {
  const m = checks ? /^(\d+)\/(\d+)/.exec(checks) : null;
  if (!m) return null;
  return m[1] === m[2] ? "pass" : "partial";
}

/** The top bar chip: PR #n with its state; opens PrDetails. */
export function PrChip({ slug, page, git }: { slug: string; page: Page; git: PageGit }) {
  const pr = page.pr;
  if (!pr) return null;
  const checks = checksTone(pr.checks);
  return (
    <Popover
      placement="bottom-end"
      width={440}
      maxHeight="min(80vh, 680px)"
      title={`Pull request #${pr.number}`}
      trigger={(p, { open }) => (
        <button {...p} type="button" className={cx("work-chip", `work-chip--${pr.state}`, open && "is-pressed")} title={pr.checks ?? undefined} aria-label={`Pull request #${pr.number} (${pr.state}${pr.checks ? `, ${pr.checks}` : ""})`}>
          <Icon name={pr.state === "merged" ? "git-merge" : "pull-request"} size={14} className="work-chip__icon" />
          <span className="work-chip__kind">PR</span>
          <span className="work-chip__n">#{pr.number}</span>
          {checks && pr.state === "open" && <span className={cx("work-chip__checks", `is-${checks}`)} aria-hidden="true" />}
        </button>
      )}
    >
      <PrDetails slug={slug} page={page} git={git} />
    </Popover>
  );
}
