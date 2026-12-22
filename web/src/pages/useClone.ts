// Cloning a repository for Add project: starts it, follows how far it is, cancels it. The daemon does the cloning, so it
// goes on when this page closes; the page picks a clone that is under way up again when it opens.
import { useEffect, useRef, useState } from "react";
import type { CloneResult, CloneState } from "../../../src/shared/templates";
import { parseRepoRef, sameRepo } from "../../../src/shared/templates";
import { api, ApiError, errorMessage } from "../api";
import { useEvent } from "../ui";

export interface Cloning {
  /** What the owner gave: a URL, owner/repo. */
  repo: string;
  /** The folder the clone's own folder goes into; empty for the daemon's choice. */
  parent: string;
  /** How far it is; null until the daemon says. */
  at: CloneState | null;
  /** Cancel was pressed. */
  cancelling: boolean;
}

export interface CloneFailure {
  message: string;
  code: string | undefined;
}

/** An answer that never came, rather than a refusal, is asked for again only after a wait this long. */
const LONG_WAIT_MS = 30_000;

/**
 * The finished clone. A browser or a tunnel can give up on an answer that takes minutes while the clone goes on: asking
 * again waits for the same one.
 */
async function whenCloned(repo: string, parent: string): Promise<CloneResult> {
  for (;;) {
    const asked = Date.now();
    try {
      return await api.cloneRepo(repo, parent || undefined);
    } catch (err) {
      const refused = err instanceof ApiError && err.code !== undefined;
      if (refused || Date.now() - asked < LONG_WAIT_MS) throw err;
    }
  }
}

/** One clone at a time. `onCloned` gets the finished one, unless the page has closed. */
export function useClone(onCloned: (clone: CloneResult) => void) {
  const [cloning, setCloning] = useState<Cloning | null>(null);
  const [failure, setFailure] = useState<CloneFailure | null>(null);
  const open = useRef(true);
  const done = useEvent(onCloned);

  useEffect(() => {
    open.current = true;
    const follow = (e: Event) => {
      const at = (e as CustomEvent<CloneState>).detail;
      setCloning((c) => (c && sameRepo(at.repo, parseRepoRef(c.repo)?.url ?? c.repo) ? { ...c, at } : c));
    };
    window.addEventListener("vb-clone", follow);
    return () => {
      open.current = false;
      window.removeEventListener("vb-clone", follow);
    };
  }, []);

  /** Clones `repo` into its own folder under `parent`, or waits for the clone of it that is under way (`at`). */
  const start = useEvent(async (repo: string, parent: string, at: CloneState | null = null) => {
    setFailure(null);
    setCloning({ repo, parent, at, cancelling: false });
    const result = await whenCloned(repo, parent).catch((err: unknown) => ({ message: errorMessage(err), code: err instanceof ApiError ? err.code : undefined }));
    if (!open.current) return;
    setCloning(null);
    if ("root" in result) done(result);
    else if (result.code !== "clone_cancelled") setFailure(result);
  });

  /** Stops it: `start` then ends as if nothing had been asked, and nothing is left on disk. */
  const cancel = useEvent(async () => {
    if (!cloning) return;
    setCloning({ ...cloning, cancelling: true });
    await api.cancelClone(cloning.repo, cloning.parent || undefined).catch(() => {});
  });

  return { cloning, failure, start, cancel, forget: useEvent(() => setFailure(null)) };
}
