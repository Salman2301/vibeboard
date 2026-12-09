// Opening the code viewer: the URL holds what is open (?code=<path>&line=<n>, or ?codefind=<Name> for "where is
// this component defined"), so Back closes it and a link reopens it; this store keeps what the URL cannot: the
// component breadcrumb it was opened with, and whether the line is approximate and should be refined by the
// daemon (`locate`) first.
import { create } from "zustand";
import { setQuery } from "../router";
import type { Crumb } from "../board/components";

export interface CodeIntent {
  path: string;
  line: number | null;
  /** The component the line belongs to: `locate` looks for its definition (or its JSX tag when approx). */
  name: string | null;
  /** The site is a generated-code position or a guess: ask the daemon to find the real line first. */
  approx: boolean;
  /** Ask the daemon to locate the site first (normalize the path, find the definition of `name`). */
  locate: boolean;
  /** The component chain, outermost first, for the breadcrumb. */
  trail: Crumb[];
  /** A thread (task id): read the file from that thread's worktree, read-only, not from the page's checkout. */
  task: string | null;
}

interface CodeStore {
  intent: CodeIntent | null;
}

export const useCodeStore = create<CodeStore>(() => ({ intent: null }));

/** Open a file in the code viewer (an opener: Back closes it). `task` opens the thread's worktree instead of the checkout. */
export function openCode(input: Partial<CodeIntent> & { path: string }): void {
  const intent: CodeIntent = { line: null, name: null, approx: false, locate: false, trail: [], task: null, ...input };
  useCodeStore.setState({ intent });
  setQuery({ code: intent.path, line: intent.line, codefind: null, codetask: intent.task }, { replace: false });
}

/** List the definitions of a component in the code viewer (the map had no source for it). */
export function findCode(name: string, trail: Crumb[] = []): void {
  useCodeStore.setState({ intent: { path: "", line: null, name, approx: true, locate: false, trail, task: null } });
  setQuery({ code: null, line: null, codefind: name, codetask: null }, { replace: false });
}

export function closeCode(): void {
  setQuery({ code: null, line: null, codefind: null, codetask: null });
}
