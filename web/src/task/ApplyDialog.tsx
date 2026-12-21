// Apply a try: what would happen (api.planApply, nothing touched yet), the files to take,
// Apply locally (merge into the branch) or open a PR, push, then the apply journal live (planned →
// verified → landed → pushed → settled → resolved) from task.updated. A task working on a pull
// request only applies locally: it lands on the PR's branch, and pushing updates the PR.
import { useEffect, useMemo, useState } from "react";
import type { ApplyFile, ApplyPlan, ApplyStep, Task } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { openCode } from "../code/store";
import { navigate, paths } from "../router";
import { action, useSettings, useTask } from "../state";
import { Badge, Button, Callout, Checkbox, Dialog, DiffStat, ErrorState, Icon, IconButton, Segmented, Skeleton, Spinner, Switch, Tooltip, cx, plural, shortSha, type IconName } from "../ui";
import { useTaskPr } from "./prTask";

type Phase = "form" | "progress";

const FLAG: Record<ApplyFile["flags"][number], { label: string; tone: "stale" | "needs" | "uncommitted" | "pending"; icon: IconName; explain: string }> = {
  untracked: { label: "Untracked", tone: "stale", icon: "file", explain: "Was untracked when the try was snapshotted: a new file the agent did not add to git." },
  "outside-inputs": { label: "Outside inputs", tone: "needs", icon: "warning", explain: "Not under this app's inputs, so no flow covered it. Check it is meant to land." },
  large: { label: "Large", tone: "pending", icon: "info", explain: "Over the size cap. Unticked by default: binaries and generated files rarely belong in the change." },
  "user-wip": { label: "Your uncommitted change", tone: "uncommitted", icon: "pen", explain: "Comes from your own uncommitted state when the thread forked, not from the agent. Unticked by default." },
};

const KIND_LETTER: Record<ApplyFile["kind"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R", untracked: "U" };

export function ApplyDialog({ open, onClose, task, slug, iteration, initialMode = "merge" }: { open: boolean; onClose: () => void; task: Task; slug: string; iteration: number; initialMode?: "merge" | "pr" }) {
  const settings = useSettings().data;
  const live = useTask(task.id).data ?? task;
  const pr = useTaskPr(task, slug);
  const prTask = pr !== null;
  const [plan, setPlan] = useState<{ status: "loading" | "ready" | "error"; data?: ApplyPlan; error?: string }>({ status: "loading" });
  const [retryKey, setRetryKey] = useState(0);
  const [mode, setMode] = useState<"merge" | "pr">(initialMode);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [push, setPush] = useState(false);
  const [override, setOverride] = useState(false);
  const [phase, setPhase] = useState<Phase>("form");
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const pushPolicy = settings?.git.pushPolicy ?? "ask";

  useEffect(() => {
    if (!open) return;
    setPhase(live.state === "applying" || live.state === "push-failed" ? "progress" : "form");
    setMode(prTask ? "merge" : initialMode);
    setOverride(false);
    setSubmitError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, iteration, initialMode, prTask]);

  // Pushing publishes: it is on only when the owner's policy says Always (a cloned template's origin is someone else's).
  useEffect(() => {
    setPush(pushPolicy === "always");
  }, [pushPolicy, open]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setPlan({ status: "loading" });
    api
      .planApply(task.id, iteration)
      .then((data) => {
        if (!alive) return;
        setPlan({ status: "ready", data });
        setSelected(Object.fromEntries(data.files.map((f) => [f.path, f.selected])));
      })
      .catch((err) => alive && setPlan({ status: "error", error: errorMessage(err) }));
    return () => {
      alive = false;
    };
  }, [open, task.id, iteration, retryKey]);

  const p = plan.data;
  // "Commit X first": commits just those files on the base checkout (the owner's click), unless other changes are
  // already staged there, which a commit would sweep in: then the Git panel, where they can choose.
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const commitWip = async (files: string[]) => {
    setCommitting(true);
    setCommitError(null);
    try {
      const base = (await api.pages(slug)).find((pg) => pg.base);
      if (!base) throw new Error("No main checkout page.");
      const status = await api.pageGitStatus(slug, base.id);
      const others = status.files.filter((f) => f.staged && !files.includes(f.path));
      if (others.length) throw new Error(`Other changes are staged on ${status.branch ?? "main"} (${others.map((f) => f.path).slice(0, 3).join(", ")}). Commit in the Git panel instead.`);
      await api.pageGitStage(slug, base.id, { paths: files });
      await api.pageGitCommit(slug, base.id, { message: `Add ${files.join(", ")}`, confirm: true });
      setRetryKey((k) => k + 1);
    } catch (err) {
      setCommitError(errorMessage(err));
    } finally {
      setCommitting(false);
    }
  };
  const chosen = useMemo(() => (p ? p.files.filter((f) => selected[f.path]) : []), [p, selected]);
  const totals = useMemo(() => chosen.reduce((acc, f) => ({ add: acc.add + (f.additions ?? 0), del: acc.del + (f.deletions ?? 0) }), { add: 0, del: 0 }), [chosen]);
  const flagsPresent = useMemo(() => [...new Set((p?.files ?? []).flatMap((f) => f.flags))], [p]);
  const conflicted = mode === "merge" && !!p && p.conflicts.length > 0;
  const blockedByRegressions = !!p && p.regressions.length > 0 && !override;
  // The try's file, from the thread's worktree (read-only): the dialog closes so the viewer is not behind it.
  const openFile = (path: string) => {
    onClose();
    openCode({ path, task: task.id });
  };
  const canSubmit = !!p && !conflicted && !blockedByRegressions && chosen.length > 0 && !busy;

  const submit = async () => {
    if (!p) return;
    setBusy(true);
    setSubmitError(null);
    try {
      await api.applyTask(task.id, { iteration, mode, push: mode === "pr" ? true : push && p.hasOrigin, files: chosen.map((f) => f.path), overrideRegressions: override || undefined });
      setPhase("progress");
    } catch (err) {
      setSubmitError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const askRebase = async () => {
    if (!p) return;
    const ok = await action(
      () => api.sayToTask(task.id, `Please rebase Try ${iteration} onto the latest ${p.target} (${shortSha(p.targetSha)}) and resolve the conflicts in: ${p.conflicts.join(", ")}. vibeboard will capture a new try when you are done.`),
      { success: "Asked the agent to rebase" },
    );
    if (ok !== null) onClose();
  };

  const title = phase === "progress" ? (live.apply?.mode === "pr" || live.state === "pr-open" ? `Opening a PR for Try ${iteration}` : `Applying Try ${iteration}`) : mode === "pr" ? `Open a PR with Try ${iteration}` : `Apply Try ${iteration} to ${p?.target ?? task.targetBranch}`;

  const footer =
    phase === "progress" ? (
      <ProgressFooter task={live} slug={slug} onClose={onClose} canOpenPr={!prTask} />
    ) : (
      <>
        <span className="apply__summary">
          {p && (
            <>
              {plural(chosen.length, "file")} <DiffStat additions={totals.add} deletions={totals.del} />
            </>
          )}
        </span>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant={mode === "pr" ? "secondary" : "primary"} icon={mode === "pr" ? "pull-request" : "git-merge"} loading={busy} disabled={!canSubmit} onClick={() => void submit()} data-autofocus>
          {mode === "pr" ? "Open PR" : push ? "Apply locally and push" : "Apply locally"}
        </Button>
      </>
    );

  return (
    <Dialog open={open} onClose={onClose} title={title} description={phase === "form" ? live.title : undefined} size="lg" footer={footer} icon={mode === "pr" ? "pull-request" : "git-merge"} className="apply-dialog">
      {phase === "progress" ? (
        <ApplyProgress task={live} />
      ) : plan.status === "error" ? (
        <ErrorState title="Couldn't plan this apply" error={plan.error} onRetry={() => setRetryKey((k) => k + 1)} />
      ) : !p ? (
        <div className="apply" aria-busy="true">
          <Skeleton height={64} radius={12} />
          <Skeleton height={36} radius={10} />
          <Skeleton height={180} radius={12} />
        </div>
      ) : (
        <div className="apply">
          {!pr && (
            <Segmented<"merge" | "pr">
              label="How to apply"
              value={mode}
              onChange={setMode}
              items={[
                { id: "merge", label: "Apply locally", icon: "git-merge" },
                { id: "pr", label: "Open a pull request", icon: "pull-request" },
              ]}
              className="apply__mode"
            />
          )}

          <div className="apply__target">
            <div className="apply__target-row">
              <span className="apply__k">Target</span>
              <span className="apply__branch">
                <Icon name="git-branch" size={14} />
                {p.target}
              </span>
              <span className="mono muted">{shortSha(p.targetSha)}</span>
            </div>
            <div className="apply__target-row">
              <span className="apply__k">Base</span>
              <span>
                {p.baseKind === "fork" ? (
                  <>Merged from the fork: the exact state you commented on (<span className="mono">{shortSha(p.base)}</span>).</>
                ) : (
                  <>
                    The agent merged newer commits from {p.target}, so vibeboard merges from git's merge base (<span className="mono">{shortSha(p.base)}</span>) and flags files that only differ
                    because of your uncommitted state at fork time.
                  </>
                )}
              </span>
            </div>
            {mode === "merge" && (
              <div className="apply__target-row">
                <span className="apply__k">Lands</span>
                <span>
                  {p.landingCheckout ? (
                    <>
                      Fast-forwards your checkout at <span className="mono">{p.landingCheckout}</span>. Git refuses (and nothing changes) if your local edits overlap.
                    </>
                  ) : (
                    <>Updates the branch ref; {p.target} is not checked out anywhere.</>
                  )}
                </span>
              </div>
            )}
            {pr && (
              <div className="apply__target-row">
                <span className="apply__k">PR</span>
                <span>
                  {p.target} is the branch of{" "}
                  <a href={pr.url} target="_blank" rel="noreferrer noopener">
                    PR #{pr.number}
                  </a>
                  : pushing it updates the pull request. Merge the PR on GitHub from its page.
                </span>
              </div>
            )}
            {mode === "pr" && (
              <div className="apply__target-row">
                <span className="apply__k">PR</span>
                <span>
                  Pushes <span className="mono">vibeboard/{task.number}-try{iteration}</span> and opens a PR into {p.target} with a before / after table of every changed screen, linked to the T3 thread.
                </span>
              </div>
            )}
          </div>

          {conflicted && p.wipConflicts.length > 0 && (
            <Callout
              tone="warning"
              title={`Commit ${p.wipConflicts.length === 1 ? p.wipConflicts[0] : plural(p.wipConflicts.length, "file")} first`}
              actions={
                <>
                  <Button size="sm" variant="primary" icon="git-commit" loading={committing} onClick={() => void commitWip(p.wipConflicts)}>
                    Commit {p.wipConflicts.length === 1 ? "it" : "them"} now
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      onClose();
                      navigate(paths.board(slug, { panel: "git" }));
                    }}
                  >
                    Open the Git panel
                  </Button>
                </>
              }
            >
              {p.wipConflicts.length === 1 ? "This file has" : "These files have"} uncommitted changes in your checkout, and the agent changed{" "}
              {p.wipConflicts.length === 1 ? "it" : "them"} too. Commit {p.wipConflicts.length === 1 ? "it" : "them"} on {p.target}, then apply.
              {commitError && <span className="apply__error"> {commitError}</span>}
              <ul className="apply__list mono">
                {p.wipConflicts.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </Callout>
          )}

          {conflicted && p.wipConflicts.length < p.conflicts.length && (
            <Callout
              tone="error"
              title={`Conflicts with ${p.target} in ${plural(p.conflicts.length - p.wipConflicts.length, "file")}`}
              actions={
                <>
                  <Button size="sm" icon="sparkle" onClick={() => void askRebase()}>
                    Ask the agent to rebase
                  </Button>
                  {!pr && (
                    <Button size="sm" variant="ghost" icon="pull-request" onClick={() => setMode("pr")}>
                      Open PR instead
                    </Button>
                  )}
                </>
              }
            >
              Nothing was touched. The merge was computed in memory and these files conflict:
              <ul className="apply__list mono">
                {p.conflicts.filter((c) => !p.wipConflicts.includes(c)).map((c) => (
                  <li key={c}>
                    <button type="button" className="apply__open mono" title={`Open ${c} from the try in the code viewer`} onClick={() => openFile(c)}>
                      {c}
                    </button>
                  </li>
                ))}
              </ul>
            </Callout>
          )}

          {p.needsVerify && mode === "merge" && !conflicted && (
            <Callout tone="agent" icon="play" title="vibeboard will run the affected flows on the merged result first">
              The merged tree differs from the try's ({p.target} moved or files are unticked), so the affected flows run on it in a temporary worktree before anything lands.
            </Callout>
          )}

          {p.regressions.length > 0 && (
            <div className="apply__regressions">
              <Callout tone="error" icon="warning" title={`${plural(p.regressions.length, "regression")} in this try`}>
                <ul className="apply__list">
                  {p.regressions.map((r) => (
                    <li key={r.screenId}>
                      <strong>{r.screenId}</strong>: {r.reason}
                    </li>
                  ))}
                </ul>
              </Callout>
              <Checkbox checked={override} onChange={setOverride} label="Apply anyway" description="I looked at these screens and the change is intended." />
            </div>
          )}

          <section className="apply__files" aria-labelledby="apply-files-title">
            <header className="apply__files-head">
              <h3 id="apply-files-title">Files</h3>
              <Checkbox
                checked={chosen.length === p.files.length ? true : chosen.length === 0 ? false : "mixed"}
                onChange={(v) => setSelected(Object.fromEntries(p.files.map((f) => [f.path, v])))}
                label={`${chosen.length} of ${p.files.length}`}
              />
            </header>
            <ul className="apply__file-list">
              {p.files.map((f) => (
                <li key={f.path} className={cx("apply-file", !selected[f.path] && "is-off")}>
                  <label className="apply-file__main">
                    <input type="checkbox" className="apply-file__check" checked={!!selected[f.path]} onChange={(e) => setSelected((s) => ({ ...s, [f.path]: e.target.checked }))} />
                    <span className={cx("apply-file__kind", `apply-file__kind--${f.kind}`)} title={f.kind}>
                      {KIND_LETTER[f.kind]}
                    </span>
                    <span className="apply-file__path" title={f.path}>
                      {f.path}
                    </span>
                  </label>
                  <span className="apply-file__aside">
                    {f.flags.map((fl) => (
                      <Tooltip key={fl} label={FLAG[fl].explain}>
                        <span tabIndex={0} className="apply-file__flag">
                          <Badge tone={FLAG[fl].tone} icon={FLAG[fl].icon} className={fl === "user-wip" ? "badge--dashed" : undefined}>
                            {FLAG[fl].label}
                          </Badge>
                        </span>
                      </Tooltip>
                    ))}
                    {f.additions !== null && <DiffStat additions={f.additions} deletions={f.deletions ?? 0} />}
                    {f.kind !== "deleted" && <IconButton icon="code" size="sm" label={`Open ${f.path} from the try`} onClick={() => openFile(f.path)} />}
                  </span>
                </li>
              ))}
            </ul>
            {flagsPresent.length > 0 && (
              <dl className="apply__legend">
                {flagsPresent.map((fl) => (
                  <div key={fl}>
                    <dt>
                      <Badge tone={FLAG[fl].tone} icon={FLAG[fl].icon}>
                        {FLAG[fl].label}
                      </Badge>
                    </dt>
                    <dd>{FLAG[fl].explain}</dd>
                  </div>
                ))}
              </dl>
            )}
          </section>

          {p.unpushed.length > 0 && (mode === "pr" || push) && (
            <Callout tone="warning" title={`${plural(p.unpushed.length, "commit")} on ${p.target} not on origin yet`}>
              {mode === "pr" ? "The PR branch starts from them, so they show up in the PR too:" : "Pushing would publish them along with this try:"}
              <ul className="apply__commits">
                {p.unpushed.map((c) => (
                  <li key={c.sha}>
                    <span className="mono">{c.short}</span>
                    <span className="apply__commit-subject">{c.subject}</span>
                    <span className="muted">{c.author}</span>
                  </li>
                ))}
              </ul>
            </Callout>
          )}

          {mode === "merge" && !p.hasOrigin && <p className="apply__push muted">This repo has no origin remote: the try lands on your local {p.target} only.</p>}
          {mode === "merge" && p.hasOrigin && (
            <div className="apply__push">
              <Switch
                checked={pushPolicy === "always" ? true : pushPolicy === "never" ? false : push}
                onChange={setPush}
                disabled={pushPolicy !== "ask"}
                label={`Push ${p.target} to origin`}
                description={
                  pushPolicy === "always"
                    ? "Your push policy is Always (Settings → Git)."
                    : pushPolicy === "never"
                      ? "Your push policy is Never (Settings → Git): it stays local."
                      : pr
                        ? `Pushing updates PR #${pr.number}. If the push is rejected, the try stays landed locally with Retry.`
                        : "If the push is rejected, the try stays landed locally with Retry and Open PR."
                }
              />
            </div>
          )}

          {submitError && (
            <Callout tone="error" title="Apply didn't start">
              {submitError}
            </Callout>
          )}
        </div>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------- progress

const ORDER: ApplyStep[] = ["planned", "verified", "landed", "pushed", "settled", "resolved", "cleaned"];

interface StepView {
  id: string;
  label: string;
  detail: string;
  status: "done" | "active" | "todo" | "skipped" | "failed";
}

function steps(task: Task): StepView[] {
  const j = task.apply;
  const pr = j?.mode === "pr" || task.state === "pr-open";
  const finished = task.state === "applied" || task.state === "pr-open";
  const at = j ? ORDER.indexOf(j.step === "failed" ? "planned" : j.step) : 0;
  const reached = (s: ApplyStep) => finished || ORDER.indexOf(s) <= at;
  const pushFailed = task.state === "push-failed";
  if (pr) {
    const list: Omit<StepView, "status">[] = [
      { id: "planned", label: "Planned", detail: "Merged in memory; nothing touched" },
      { id: "pushed", label: "Pushed the PR branch", detail: `vibeboard/${task.number}-try${j?.iteration ?? ""}` },
      { id: "pr", label: "Opened the pull request", detail: task.pr ? `PR #${task.pr.number}, linked to the T3 thread` : "With a before / after table of every changed screen" },
    ];
    const done = finished ? 3 : 1;
    return list.map((s, i) => ({ ...s, status: i < done ? "done" : i === done ? "active" : "todo" }));
  }
  const commit = task.appliedCommit ?? j?.commit;
  const list: (Omit<StepView, "status"> & { step: ApplyStep; skip?: boolean })[] = [
    { id: "planned", step: "planned", label: "Planned", detail: "Merged in memory; nothing touched yet" },
    { id: "verified", step: "verified", label: "Verified", detail: "Affected flows on the merged result" },
    { id: "landed", step: "landed", label: "Landed", detail: commit ? `${shortSha(commit)} on ${task.targetBranch}` : `Commit on ${task.targetBranch}` },
    { id: "pushed", step: "pushed", label: "Pushed", detail: j?.push === false ? "Skipped: stays local" : `origin/${task.targetBranch}`, skip: j?.push === false },
    { id: "settled", step: "settled", label: "Settled the T3 thread", detail: "So T3 can clean it up" },
    { id: "resolved", step: "resolved", label: "Resolved the comments", detail: "With a reply naming the commit" },
  ];
  let activeSet = false;
  return list.map((s) => {
    if (s.skip) return { ...s, status: "skipped" as const };
    if (pushFailed && s.step === "pushed") return { ...s, status: "failed" as const, detail: j?.error ?? "The push was rejected" };
    if (pushFailed && ORDER.indexOf(s.step) > ORDER.indexOf("pushed")) return { ...s, status: "todo" as const };
    if (reached(s.step)) return { ...s, status: "done" as const };
    if (!activeSet && task.state === "applying") {
      activeSet = true;
      return { ...s, status: "active" as const };
    }
    return { ...s, status: "todo" as const };
  });
}

function ApplyProgress({ task }: { task: Task }) {
  const list = steps(task);
  return (
    <div className="apply-progress">
      <ol className="journal" aria-label="Apply progress">
        {list.map((s) => (
          <li key={s.id} className={cx("journal__step", `is-${s.status}`)}>
            <span className="journal__icon" aria-hidden="true">
              {s.status === "done" ? <Icon name="check" size={13} stroke={2.6} /> : s.status === "active" ? <Spinner size={14} /> : s.status === "failed" ? <Icon name="x" size={13} stroke={2.6} /> : s.status === "skipped" ? <Icon name="minus" size={13} /> : null}
            </span>
            <span className="journal__text">
              <span className="journal__label">
                {s.label}
                <span className="sr-only"> ({s.status})</span>
              </span>
              <span className="journal__detail">{s.detail}</span>
            </span>
          </li>
        ))}
      </ol>
      {task.state === "applied" && (
        <Callout tone="success" title={`Applied on ${task.targetBranch}`}>
          The board recaptures {task.targetBranch} to confirm the new versions. If that run shows regressions, the task reopens.
        </Callout>
      )}
      {task.state === "pr-open" && task.pr && (
        <Callout tone="agent" icon="pull-request" title={`PR #${task.pr.number} is open`}>
          When T3 reports it merged, the comments resolve and the thread settles.{" "}
          <a href={task.pr.url} target="_blank" rel="noreferrer noopener">
            Open on GitHub
          </a>
        </Callout>
      )}
      {task.state === "push-failed" && (
        <Callout tone="error" title="Landed locally, the push was rejected">
          {task.apply?.error ?? "origin has commits you don't have."} The commit stays on your local {task.targetBranch}. Retry once you have pulled, or open a PR instead.
        </Callout>
      )}
    </div>
  );
}

function ProgressFooter({ task, slug, onClose, canOpenPr }: { task: Task; slug: string; onClose: () => void; /** false for a task working on a PR (it pushes to the PR's branch) */ canOpenPr: boolean }) {
  const [busy, setBusy] = useState<"retry" | "pr" | null>(null);
  if (task.state === "push-failed")
    return (
      <>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
        {canOpenPr && (
          <Button
            icon="pull-request"
            loading={busy === "pr"}
            onClick={async () => {
              setBusy("pr");
              await action(() => api.applyTask(task.id, { iteration: task.appliedIteration ?? task.iterations.at(-1)?.n ?? 1, mode: "pr", push: true }), { success: "Opening a PR" });
              setBusy(null);
            }}
          >
            Open PR
          </Button>
        )}
        <Button
          variant="primary"
          icon="refresh"
          loading={busy === "retry"}
          onClick={async () => {
            setBusy("retry");
            await action(() => api.retryApply(task.id));
            setBusy(null);
          }}
        >
          Retry push
        </Button>
      </>
    );
  const done = task.state === "applied" || task.state === "pr-open";
  return (
    <>
      {done && (
        <Button variant="ghost" icon="board" onClick={() => navigate(paths.board(slug))}>
          View on board
        </Button>
      )}
      <Button variant={done ? "primary" : "secondary"} onClick={onClose}>
        {done ? "Done" : "Hide"}
      </Button>
    </>
  );
}

export { ApplyProgress };
