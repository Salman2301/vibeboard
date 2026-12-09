// Git recovery shapes (docs/plans/core-flow-redesign.md, decisions 25 to 28): why a pull failed, how it may be retried,
// how far a merge or rebase has come, which side is which, and what Fix with AI is asked to fix.

/** Why a pull failed, decided from the repository's state first and from git's English text only for auth and network. */
export type PullFailureKind = "local-changes" | "untracked-in-way" | "diverged" | "auth" | "network" | "other";

/** How a pull may run: ff-only (the default), stash (stash, pull, reapply), merge and rebase (both need `confirm`). */
export type PullMode = "ff-only" | "stash" | "merge" | "rebase";

export interface PullFailure {
  kind: PullFailureKind;
  /** local-changes: the edited files the upstream also changes. untracked-in-way: the untracked files the upstream adds. */
  files: string[];
  /** Commits only here and commits only on the upstream, after the pull's own fetch. */
  ahead: number;
  behind: number;
  upstream: string | null;
}

/** A merge, rebase, cherry-pick or revert stopped half way: where it is, and what it is replaying onto. */
export interface OperationProgress {
  /** "2 of 5" (rebase); null when git does not say (a merge, a single cherry-pick). */
  step: number | null;
  total: number | null;
  /** Files still conflicted. */
  conflicted: number;
  /** Rebasing `branch` onto `onto`; a merge: merging `onto` into `branch`. Short names. */
  branch: string | null;
  onto: string | null;
}

/** Git's --ours / --theirs as the person reads them: swapped in a rebase (ours is the branch rebased onto). */
export interface ConflictSides {
  ours: string;
  theirs: string;
}

export type OperationAction = "continue" | "abort" | "skip";

export type ResolveTake = "ours" | "theirs";

/** What Fix with AI is asked to fix: a failed pull, a stopped merge or rebase, or whatever the Git panel shows. */
export type FixAction = "pull" | "operation" | "other";

/** The thread that is fixing a checkout's git problem (the Git header says "Thread #n is fixing this"). */
export interface FixThread {
  taskId: string;
  number: number;
}
