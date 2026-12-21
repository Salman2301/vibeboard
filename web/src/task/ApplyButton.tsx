// Apply, one tap: plans the try in memory and lands it at once, unless there is something to decide (a conflict, a
// broken screen, a file left out…), which opens ApplyDialog. The ▾ menu has the other ways to take a try: push it too,
// open a pull request, put it on a branch, or choose the files.
//   <ApplyButton task={task} slug={slug} n={it.n} />
// ApplyStatus is what happens next, in place: the steps while it runs, why it stopped with the buttons that fix it, or
// where it landed. Null when the thread has nothing to say about an apply.
//   <ApplyStatus task={task} slug={slug} />
import { useState } from "react";
import type { Task } from "../../../src/shared/types";
import { applyQuestion, applyStopOf, type ApplyStop } from "../../../src/shared/applyFlow";
import { api } from "../api";
import { navigate, paths } from "../router";
import { action, useSettings } from "../state";
import { Button, ButtonGroup, Callout, Icon, IconButton, Menu, Spinner, copyText, cx, shortSha, toast, type MenuItem } from "../ui";
import { ApplyDialog } from "./ApplyDialog";
import { useTaskPr } from "./prTask";

/** Branch names longer than this stay out of the button (its title has them). */
const SHORT_NAME = 16;

type Mode = "merge" | "pr";

export function ApplyButton({ task, slug, n, className }: { task: Task; slug: string; n: number; className?: string }) {
  const policy = useSettings().data?.git.pushPolicy ?? "ask";
  // A task on a pull request lands on the PR's branch: no PR of its own.
  const pr = useTaskPr(task, slug);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<{ mode: Mode; push: boolean } | null>(null);
  const always = policy === "always";

  const land = async (mode: Mode, push: boolean) => {
    setBusy(true);
    await action(
      async () => {
        const plan = await api.planApply(task.id, n);
        const publish = mode === "pr" || (push && plan.hasOrigin);
        if (applyQuestion(plan, publish)) return setDialog({ mode, push: publish });
        await api.applyTask(task.id, { iteration: n, mode, push: publish, files: plan.files.filter((f) => f.selected).map((f) => f.path) });
      },
      { error: "Couldn't apply it" },
    );
    setBusy(false);
  };
  const copyBranch = async () => {
    const made = await action(() => api.tryBranch(task.id, n), { error: "Couldn't make a branch" });
    if (!made) return;
    if (await copyText(made.branch)) toast.success("Branch name copied", made.branch);
    else toast({ title: "Branch ready", body: made.branch, tone: "success" });
  };

  const items: MenuItem[] = [
    ...(policy === "ask" ? [{ id: "push", label: "Apply and push", hint: `Then send ${task.targetBranch} to GitHub`, icon: "arrow-up-right" as const, onSelect: () => void land("merge", true) }] : []),
    ...(pr ? [] : [{ id: "pr", label: "Open a pull request", hint: `Leaves ${task.targetBranch} as it is`, icon: "pull-request" as const, onSelect: () => void land("pr", true) }]),
    { id: "branch", label: "Copy as a branch", hint: "Copies its name", icon: "git-branch", onSelect: () => void copyBranch() },
    { type: "separator" },
    { id: "files", label: "Choose files…", icon: "code", onSelect: () => setDialog({ mode: "merge", push: always }) },
  ];
  const verb = always ? "Apply and push" : "Apply";
  const label = pr ? `${verb} to PR #${pr.number}` : task.targetBranch.length <= SHORT_NAME ? `${verb} to ${task.targetBranch}` : verb;

  return (
    <>
      <ButtonGroup label="Apply this try" className={cx("apply-split", className)}>
        <Button size="sm" variant="primary" icon="check" loading={busy} onClick={() => void land("merge", always)} title={`Puts Try ${n} on ${task.targetBranch}`} className="apply-split__main">
          {label}
        </Button>
        <Menu label="More ways to apply" width={280} items={items} trigger={(p) => <IconButton {...p} icon="chevron-down" size="sm" variant="primary" label="More ways to apply" disabled={busy} className="apply-split__more" />} />
      </ButtonGroup>
      {dialog && <ApplyDialog open onClose={() => setDialog(null)} task={task} slug={slug} iteration={n} initialMode={dialog.mode} initialPush={dialog.push} />}
    </>
  );
}

// ---------------------------------------------------------------- what happens next

export function ApplyStatus({ task, slug }: { task: Task; slug: string }) {
  const stop = applyStopOf(task);
  if (stop) return <Stopped task={task} slug={slug} stop={stop} />;
  if (task.state === "applying") return <Applying task={task} />;
  if (task.state === "applied") return <Applied task={task} slug={slug} />;
  return null;
}

interface Step {
  id: string;
  label: string;
  status: "done" | "active" | "todo";
}

/** The steps the owner cares about; settling the thread and resolving the comments are not theirs to watch. */
function stepsOf(task: Task): Step[] {
  const j = task.apply;
  const pr = j?.mode === "pr";
  const labels = pr
    ? ["Check it still fits", "Open the pull request"]
    : ["Check it still fits", `Save to ${task.targetBranch}`, ...(j?.push ? ["Push to GitHub"] : [])];
  const passed = ["planned", "verified", "landed", "pushed"].indexOf(j?.step ?? "planned");
  const done = passed < 0 ? labels.length : pr ? Math.min(passed, 1) : passed;
  return labels.map((label, i) => ({ id: label, label, status: i < done ? "done" : i === done ? "active" : "todo" }));
}

function Applying({ task }: { task: Task }) {
  return (
    <section className="apply-status" role="status" aria-label={`Applying Try ${task.apply?.iteration ?? ""}`}>
      <ol className="apply-steps">
        {stepsOf(task).map((s) => (
          <li key={s.id} className={cx("apply-steps__step", `is-${s.status}`)}>
            <span className="apply-steps__icon" aria-hidden="true">
              {s.status === "done" ? <Icon name="check" size={12} stroke={2.8} /> : s.status === "active" ? <Spinner size={14} /> : null}
            </span>
            {s.label}
            <span className="sr-only"> ({s.status})</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Applied({ task, slug }: { task: Task; slug: string }) {
  const pushed = task.apply?.mode === "merge" && task.apply.push;
  return (
    <Callout
      tone={task.error ? "warning" : "success"}
      icon={task.error ? "warning" : "check-circle"}
      title={`Applied to ${task.targetBranch}${pushed ? " and pushed" : ""}`}
      className="apply-status apply-status--done"
      actions={
        <Button size="sm" icon="board" onClick={() => navigate(paths.board(slug))}>
          See it on the board
        </Button>
      }
    >
      {task.error ?? `New screenshots come in when ${task.targetBranch} is checked out in your main folder.`}
      {task.appliedCommit && (
        <>
          {" "}
          Commit <span className="mono">{shortSha(task.appliedCommit)}</span>.
        </>
      )}
    </Callout>
  );
}

function Stopped({ task, slug, stop }: { task: Task; slug: string; stop: ApplyStop }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState(false);
  const run = async (id: string, fn: () => Promise<unknown>, success?: string) => {
    setBusy(id);
    await action(fn, success ? { success } : {});
    setBusy(null);
  };
  const n = task.apply?.iteration ?? task.iterations.at(-1)?.n ?? 1;
  const again = (primary: boolean) => (
    <Button size="sm" variant={primary ? "primary" : "secondary"} icon="refresh" loading={busy === "again"} disabled={!!busy} onClick={() => void run("again", () => api.retryApply(task.id))}>
      Try again
    </Button>
  );
  const buttons = () => {
    switch (stop.kind) {
      case "sign":
        return (
          <>
            {again(true)}
            <Button size="sm" loading={busy === "unsigned"} disabled={!!busy} onClick={() => void run("unsigned", () => api.retryApply(task.id, { unsigned: true }))}>
              Apply without a signature
            </Button>
          </>
        );
      case "conflicts":
        return (
          <Button size="sm" variant="primary" icon="sparkle" loading={busy === "rebase"} disabled={!!busy} onClick={() => void run("rebase", () => api.askRebase(task.id, n), "Asked the agent to fix it")}>
            Ask the agent to fix it
          </Button>
        );
      case "overlap":
        return (
          <Button size="sm" variant="primary" onClick={() => setDialog(true)}>
            See the files
          </Button>
        );
      case "regressions":
        return (
          <>
            {again(true)}
            <Button size="sm" loading={busy === "anyway"} disabled={!!busy} onClick={() => void run("anyway", () => api.retryApply(task.id, { overrideRegressions: true }))}>
              Apply anyway
            </Button>
          </>
        );
      default:
        return again(true);
    }
  };
  return (
    <>
      <Callout tone="error" title={stop.title} className="apply-status apply-status--stopped" actions={buttons()}>
        {stop.text}
        {stop.detail && (
          <details className="apply-status__detail">
            <summary>What git said</summary>
            <p className="mono">{stop.detail}</p>
          </details>
        )}
      </Callout>
      {dialog && <ApplyDialog open onClose={() => setDialog(false)} task={task} slug={slug} iteration={n} initialMode={task.apply?.mode ?? "merge"} initialPush={task.apply?.push ?? false} />}
    </>
  );
}
