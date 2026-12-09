// The banner pinned under the Git header while a merge, rebase, cherry-pick or revert is stopped in the checkout
// (docs/plans/core-flow-redesign.md, decision 27): where it is ("Rebasing main onto origin/main · 2 of 5 · 3 conflicted"),
// Continue (off until no file is conflicted), Skip (rebase and cherry-pick), Abort (asks first) and Fix with AI.
import { useState } from "react";
import type { GitOperation, WorkingStatus } from "../../../src/shared/types";
import { gitApi } from "../api/git";
import { Button, ConfirmDialog, plural } from "../ui";
import { loadPageGit } from "../work/data";
import type { GitWork } from "./state";

const NAMES: Record<GitOperation, { doing: string; done: string }> = {
  rebase: { doing: "Rebasing", done: "rebase" },
  merge: { doing: "Merging", done: "merge" },
  "cherry-pick": { doing: "Cherry-picking", done: "cherry-pick" },
  revert: { doing: "Reverting", done: "revert" },
};

/** "Rebasing main onto origin/main · 2 of 5 · 3 conflicted". */
export function operationLine(s: Pick<WorkingStatus, "operation" | "operationProgress" | "branch">): string {
  if (!s.operation) return "";
  const p = s.operationProgress;
  const name = NAMES[s.operation].doing;
  const branch = p?.branch ?? s.branch ?? "this branch";
  const what = s.operation === "rebase" ? `${name} ${branch}${p?.onto ? ` onto ${p.onto}` : ""}` : s.operation === "merge" ? `${name} ${p?.onto ?? "a branch"} into ${branch}` : `${name} ${p?.onto ?? "a commit"}`;
  const parts = [what];
  if (p?.step && p.total) parts.push(`${p.step} of ${p.total}`);
  parts.push(p && p.conflicted > 0 ? `${p.conflicted} conflicted` : "no conflicts left");
  return parts.join(" · ");
}

export function Operation({ work }: { work: GitWork }) {
  const s = work.status!;
  const { slug, page } = work;
  const op = s.operation;
  const [asking, setAsking] = useState(false);
  if (!op) return null;
  const left = s.operationProgress?.conflicted ?? s.files.filter((f) => f.conflicted).length;
  const writable = s.checkout.writable;
  const busy = !!work.busy;
  const name = NAMES[op].done;

  const run = async (action: "continue" | "skip" | "abort") => {
    const done = await work.act(`op:${action}`, () => gitApi.operation(slug, page.id, { action, confirm: action === "abort" || undefined }), {
      error: action === "continue" ? `Couldn't continue the ${name}` : action === "skip" ? "Couldn't skip it" : `Couldn't abort the ${name}`,
      success: (r) => (r.ok && !r.status.operation ? (action === "abort" ? `Aborted the ${name}` : `The ${name} is done`) : null),
      keepOutput: true,
    });
    // HEAD moved: a work page's branch chip follows.
    if (done && page.kind === "work") void loadPageGit(slug, page.id);
    return done;
  };
  const fixIt = () =>
    work.act("fix", () => gitApi.fix(slug, page.id, { action: "operation", output: work.output?.text ?? "" }), { error: "Couldn't start the thread", result: () => null, success: (t) => `Thread #${t.number} is fixing this` }).then((t) => {
      if (t) work.reload();
    });

  return (
    <div className="gtree-op" role="status">
      <span className="gtree-op__text" title={operationLine(s)}>
        {operationLine(s)}
      </span>
      {writable && (
        <div className="gtree-op__acts">
          <Button size="sm" variant="primary" disabled={busy || left > 0} loading={work.busy === "op:continue"} onClick={() => void run("continue")} title={left > 0 ? `${plural(left, "file")} still conflicted: settle ${left === 1 ? "it" : "them"} first` : `Finish this step of the ${name}`}>
            Continue
          </Button>
          {(op === "rebase" || op === "cherry-pick") && (
            <Button size="sm" variant="secondary" disabled={busy} loading={work.busy === "op:skip"} onClick={() => void run("skip")} title="Drop the commit being applied and go on">
              Skip
            </Button>
          )}
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => setAsking(true)}>
            Abort
          </Button>
          <Button size="sm" variant="ghost" icon="sparkle" disabled={busy} loading={work.busy === "fix"} onClick={() => void fixIt()} title="A thread works on it in this checkout">
            Fix with AI
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={asking}
        danger
        onClose={() => setAsking(false)}
        title={`Abort the ${name}?`}
        confirmLabel={`Abort the ${name}`}
        busy={work.busy === "op:abort"}
        onConfirm={async () => {
          await run("abort");
          setAsking(false);
        }}
      >
        The branch goes back to how it was before the {name} started. What you settled so far is dropped.
      </ConfirmDialog>
    </div>
  );
}
