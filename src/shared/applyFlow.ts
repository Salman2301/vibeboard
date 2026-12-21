// What the Apply button does, as pure functions: whether one tap may land a try or the owner has to decide something
// first, and what to say and offer when an apply stopped. The messages it reads are the ones src/tasks/apply.ts writes.
import type { ApplyPlan, Task } from "./types.ts";

/** Why Apply opens its dialog instead of landing at once; null when nothing needs a decision. */
export type ApplyQuestion = "conflicts" | "regressions" | "nothing" | "left-out" | "unpushed";

/**
 * One tap lands a try unless the owner has something to decide: it conflicts, it broke a screen, no file is chosen,
 * a large file of the change would be left out, or a push would publish commits that are not part of it. The owner's
 * own uncommitted files are left out without asking: they stay in the checkout as they are.
 */
export function applyQuestion(plan: ApplyPlan, publish: boolean): ApplyQuestion | null {
  if (plan.conflicts.length) return "conflicts";
  if (plan.regressions.length) return "regressions";
  if (!plan.files.some((f) => f.selected)) return "nothing";
  if (plan.files.some((f) => !f.selected && !f.flags.includes("user-wip"))) return "left-out";
  if (publish && plan.unpushed.length) return "unpushed";
  return null;
}

export type ApplyStopKind = "sign" | "conflicts" | "overlap" | "regressions" | "moved" | "identity" | "remote" | "agent" | "other";

export interface ApplyStop {
  kind: ApplyStopKind;
  title: string;
  /** One or two plain sentences: what happened and what to do. */
  text: string;
  /** What the machine said, when the text does not already carry it. */
  detail: string | null;
}

/** An apply's error in words. */
export function explainApplyStop(error: string, target: string): ApplyStop {
  const stop = (kind: ApplyStopKind, title: string, text: string, detail: string | null = error): ApplyStop => ({ kind, title, text, detail });
  // Journals written before "Could not sign the commit" existed say "Could not create the commit" for both.
  if (/^Could not sign the commit|1Password|gpg failed to sign|failed to sign/i.test(error)) {
    const app = /1Password/i.test(error) ? "1Password" : "Your signing app";
    return stop("sign", "Git couldn't sign the commit", `${app} isn't answering on your computer. Open and unlock it, then try again. Or apply without a signature.`);
  }
  if (/^Verify found regressions|may break /i.test(error)) return stop("regressions", "A screen looks different", `Together with the newest ${target}, a screen changed or its flow failed.`);
  if (/overlap this change|uncommitted changes in your checkout/i.test(error)) return stop("overlap", "You're editing the same file", "Your own uncommitted edits touch a file this try changes. Commit them first, then apply.");
  if (/conflicts? with /i.test(error)) return stop("conflicts", `It clashes with ${target}`, `${target} changed the same lines since this try started. The agent can fix that.`);
  if (/ moved since you opened Apply/i.test(error)) return stop("moved", `${target} just changed`, "A new commit arrived while this was applying. Try again.", null);
  if (/user\.name and user\.email/i.test(error)) return stop("identity", "Git doesn't know who you are", "Set your name and email in git on your computer, then try again.");
  if (/^Cannot reach origin|^Could not push|no remote named origin|gh could not open/i.test(error)) return stop("remote", "Couldn't reach GitHub", "Nothing changed on your branch. Check the connection or your access, then try again.");
  if (/agent did not stop/i.test(error)) return stop("agent", "The agent is still working", "Stop it, then try again.", null);
  return stop("other", "It wasn't applied", `Nothing changed on ${target}. You can try again.`);
}

/** The stop of a thread's last apply, while that is what the thread is stopped on; null otherwise. */
export function applyStopOf(task: Pick<Task, "state" | "error" | "apply" | "targetBranch">): ApplyStop | null {
  const j = task.apply;
  if (!j || j.step !== "failed" || !j.error || task.error !== j.error || (task.state !== "review" && task.state !== "no-changes")) return null;
  return explainApplyStop(j.error, j.target || task.targetBranch);
}
