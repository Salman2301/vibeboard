// What the owner has to decide before a try lands: files that conflict, screens it broke, files left out, commits a push
// would publish. ApplyButton opens it only for those, or for "Choose files…"; how the apply goes shows in ApplyStatus.
// A task working on a pull request only lands on the PR's branch, and pushing updates the PR.
import { useEffect, useMemo, useState } from "react";
import type { ApplyFile, ApplyPlan, Task } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { openCode } from "../code/store";
import { navigate, paths } from "../router";
import { action, useSettings } from "../state";
import { Badge, Button, Callout, Checkbox, Dialog, DiffStat, ErrorState, IconButton, Skeleton, Switch, Tooltip, cx, plural, type IconName } from "../ui";
import { useTaskPr } from "./prTask";

const FLAG: Record<ApplyFile["flags"][number], { label: string; tone: "stale" | "needs" | "uncommitted" | "pending"; icon: IconName; explain: string }> = {
  untracked: { label: "Untracked", tone: "stale", icon: "file", explain: "Was untracked when the try was snapshotted: a new file the agent did not add to git." },
  "outside-inputs": { label: "Outside inputs", tone: "needs", icon: "warning", explain: "Not under this app's inputs, so no flow covered it. Check it is meant to land." },
  large: { label: "Large", tone: "pending", icon: "info", explain: "Over the size cap. Unticked by default: binaries and generated files rarely belong in the change." },
  "user-wip": { label: "Your uncommitted change", tone: "uncommitted", icon: "pen", explain: "Comes from your own uncommitted state when the thread forked, not from the agent. Unticked by default." },
};

const KIND_LETTER: Record<ApplyFile["kind"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R", untracked: "U" };

export function ApplyDialog({ open, onClose, task, slug, iteration, initialMode = "merge", initialPush = false }: { open: boolean; onClose: () => void; task: Task; slug: string; iteration: number; initialMode?: "merge" | "pr"; initialPush?: boolean }) {
  const settings = useSettings().data;
  const pr = useTaskPr(task, slug);
  const prTask = pr !== null;
  const [plan, setPlan] = useState<{ status: "loading" | "ready" | "error"; data?: ApplyPlan; error?: string }>({ status: "loading" });
  const [retryKey, setRetryKey] = useState(0);
  const [mode, setMode] = useState<"merge" | "pr">(initialMode);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [push, setPush] = useState(initialPush);
  const [override, setOverride] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const pushPolicy = settings?.git.pushPolicy ?? "ask";

  useEffect(() => {
    if (!open) return;
    setMode(prTask ? "merge" : initialMode);
    setOverride(false);
    setSubmitError(null);
  }, [open, iteration, initialMode, prTask]);

  // Pushing publishes: on only when the owner asked for it or their policy says Always.
  useEffect(() => {
    setPush(pushPolicy === "always" || (pushPolicy === "ask" && initialPush));
  }, [pushPolicy, initialPush, open]);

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
  const conflicted = !!p && p.conflicts.length > 0;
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
      onClose();
    } catch (err) {
      setSubmitError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const askRebase = async () => {
    if (!p) return;
    const ok = await action(() => api.askRebase(task.id, iteration), { success: "Asked the agent to fix it" });
    if (ok !== null) onClose();
  };

  const title = mode === "pr" ? `Open a pull request with Try ${iteration}` : `Apply Try ${iteration} to ${p?.target ?? task.targetBranch}`;
  const leftOut = p ? p.files.filter((f) => !f.selected && !f.flags.includes("user-wip")) : [];

  const footer = (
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
      <Button variant="primary" icon={mode === "pr" ? "pull-request" : "check"} loading={busy} disabled={!canSubmit} onClick={() => void submit()} data-autofocus>
        {mode === "pr" ? "Open pull request" : push && p?.hasOrigin ? "Apply and push" : "Apply"}
      </Button>
    </>
  );

  return (
    <Dialog open={open} onClose={onClose} title={title} description={task.title} size="lg" footer={footer} icon={mode === "pr" ? "pull-request" : "git-merge"} className="apply-dialog">
      {plan.status === "error" ? (
        <ErrorState title="Couldn't plan this apply" error={plan.error} onRetry={() => setRetryKey((k) => k + 1)} />
      ) : !p ? (
        <div className="apply" aria-busy="true">
          <Skeleton height={64} radius={12} />
          <Skeleton height={36} radius={10} />
          <Skeleton height={180} radius={12} />
        </div>
      ) : (
        <div className="apply">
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
              title={`It clashes with ${p.target}`}
              actions={
                <>
                  <Button size="sm" icon="sparkle" onClick={() => void askRebase()}>
                    Ask the agent to fix it
                  </Button>
                </>
              }
            >
              Nothing changed yet. {p.target} and this try both changed:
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

          {leftOut.length > 0 && (
            <Callout tone="warning" title={`${plural(leftOut.length, "file")} left out`}>
              {leftOut.length === 1 ? "It is" : "They are"} large, so {leftOut.length === 1 ? "it is" : "they are"} not ticked below. Tick {leftOut.length === 1 ? "it" : "them"} if the change needs {leftOut.length === 1 ? "it" : "them"}.
            </Callout>
          )}

          {p.regressions.length > 0 && (
            <div className="apply__regressions">
              <Callout tone="error" icon="warning" title={`${plural(p.regressions.length, "screen")} may be broken`}>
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

          {mode === "merge" && p.hasOrigin && (
            <div className="apply__push">
              <Switch
                checked={pushPolicy === "always" ? true : pushPolicy === "never" ? false : push}
                onChange={setPush}
                disabled={pushPolicy !== "ask"}
                label={`Push ${p.target} to GitHub`}
                description={
                  pushPolicy === "always"
                    ? "Always on (Settings → Git)."
                    : pushPolicy === "never"
                      ? "Off (Settings → Git): it stays on this computer."
                      : pr
                        ? `This updates PR #${pr.number}.`
                        : undefined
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
