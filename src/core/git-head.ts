// What a checkout has checked out, read from git's own files: no process, so it can be asked for every station on every
// refresh. Anything unusual (reftable storage, a symbolic branch, a folder below the checkout) answers undefined and the
// caller asks git.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const read = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/** The git folder of a checkout: `.git` itself, or where a worktree's or submodule's `.git` file points. */
function gitDir(checkout: string): string | null {
  const dot = join(checkout, ".git");
  try {
    if (statSync(dot).isDirectory()) return dot;
  } catch {
    return null;
  }
  const to = /^gitdir: (.+?)\r?\n?$/.exec(read(dot) ?? "")?.[1];
  return to ? resolve(checkout, to) : null;
}

/** Where a checkout's branches live: its git folder, or the main one of a worktree. Null when that cannot be told, or its refs are not files. */
function commonDir(checkout: string): string | null {
  const dir = gitDir(checkout);
  if (!dir) return null;
  const common = read(join(dir, "commondir"))?.trim();
  const refs = common ? resolve(dir, common) : dir;
  return existsSync(join(refs, "reftable")) || !existsSync(join(refs, "refs")) ? null : refs;
}

/** A ref's commit from its own file, else from packed-refs. */
function lookUp(refs: string, name: string): string | null | undefined {
  const loose = read(join(refs, name))?.trim();
  if (loose) return SHA.test(loose) ? loose : undefined;
  const packed = read(join(refs, "packed-refs")) ?? "";
  const at = packed.indexOf(` ${name}\n`);
  if (at < 0) return null;
  const sha = packed.slice(packed.lastIndexOf("\n", at) + 1, at);
  return SHA.test(sha) ? sha : undefined;
}

/** The commit and branch (null when detached) at `checkout`; `sha` is null on a branch with no commit yet; undefined when only git can tell. */
export function readHead(checkout: string): { sha: string | null; branch: string | null } | undefined {
  const dir = gitDir(checkout);
  const head = dir && read(join(dir, "HEAD"))?.trim();
  if (!head) return undefined;
  if (SHA.test(head)) return { sha: head, branch: null };
  const name = /^ref: (refs\/heads\/.+)$/.exec(head)?.[1];
  const refs = name ? commonDir(checkout) : null;
  if (!name || refs === null) return undefined;
  const sha = lookUp(refs, name);
  return sha === undefined ? undefined : { sha, branch: name.slice("refs/heads/".length) };
}

/** The commit a full ref (`refs/heads/main`) names in `checkout`'s repository; null when there is no such ref; undefined when only git can tell. */
export function readRef(checkout: string, name: string): string | null | undefined {
  const refs = commonDir(checkout);
  return refs === null ? undefined : lookUp(refs, name);
}
