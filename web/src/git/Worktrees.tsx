// The Git tab's Worktrees: every worktree of the project, labelled by whose it is (main checkout, your worktree, Task
// #12, T3 thread, vibeboard page), with its branch, edits and position; Open board (the main board, a page's board, or
// a worktree page for one of yours, created or found), New worktree (an existing branch or a new one, at a path beside
// the repo by default) and Remove (confirmed; git's refusal of a worktree with edits asks a second time, for --force).
// Worktree actions run from the main checkout: their answers carry its status, which the panel takes only when it
// shows the main checkout.
import { useState } from "react";
import type { WorktreeEntry } from "../../../src/shared/types";
import { api } from "../api";
import { navigate, paths } from "../router";
import { loadPages, usePages } from "../state";
import { Badge, Button, Checkbox, ConfirmDialog, ErrorState, Segmented, Select, SkeletonText, TextField, cx, shortSha, toast } from "../ui";
import { basename, ltr, useFetch } from "../work/data";
import { WORKTREE_TONE, defaultWorktreePath, filterBranches, newBranchName, worktreeBoardRoute } from "./model";
import { Section } from "./parts";
import type { GitWork } from "./state";

export function Worktrees({ work }: { work: GitWork }) {
  return (
    <Section id="worktrees" title="Worktrees" defaultOpen={false}>
      {() => <WorktreeBody work={work} />}
    </Section>
  );
}

function WorktreeBody({ work }: { work: GitWork }) {
  const { slug, page } = work;
  const [tick, setTick] = useState(0);
  const res = useFetch(() => api.worktrees(slug), [slug, tick, work.status?.branch]);
  const pages = usePages(slug).data;
  const [adding, setAdding] = useState(false);
  const [remove, setRemove] = useState<{ w: WorktreeEntry; force: boolean } | null>(null);
  const writable = work.status?.checkout.writable ?? false;
  const isMain = work.status?.checkout.kind === "main";
  const busy = !!work.busy;
  const list = res.data;
  const main = list?.find((w) => w.kind === "main") ?? null;
  const thisBoard = (w: WorktreeEntry) => w.pageId === page.id || (w.kind === "main" && page.base);

  const openBoard = async (w: WorktreeEntry) => {
    const route = worktreeBoardRoute(w);
    if (route === "base") return navigate(paths.board(slug, { panel: "git" }));
    if (route === "page") {
      const found = pages?.find((p) => p.id === w.pageId) ?? (await api.pages(slug).catch(() => [])).find((p) => p.id === w.pageId);
      if (found) navigate(paths.page(slug, found, { panel: "git" }));
      else toast.warning("Its board is not listed", "The page may be archived: open it from the pages menu.");
      return;
    }
    if (route !== "create") return;
    const p = await work.act(`board:${w.path}`, () => api.worktreeBoard(slug, w.path), { error: `Couldn't open the board of ${basename(w.path)}`, result: () => null });
    if (!p) return;
    void loadPages(slug);
    navigate(paths.page(slug, p, { panel: "git" }));
  };

  const added = (ok: boolean) => {
    setAdding(false);
    if (ok) setTick((n) => n + 1);
  };

  const doRemove = async (w: WorktreeEntry, force: boolean) => {
    const name = basename(w.path);
    const r = await work.act(`remove:${w.path}`, () => api.removeWorktree(slug, { path: w.path, force: force || undefined, confirm: true }), {
      error: `Couldn't remove ${name}`,
      apply: isMain,
      success: (v) => (v.ok ? `Removed the worktree ${name}` : null),
    });
    setTick((n) => n + 1);
    // git refused because it has edits (or checked-out submodules): ask again, for --force.
    setRemove(r && !r.ok && r.needsForce && !force ? { w, force: true } : null);
  };

  return (
    <div className="gtree-wt">
      {!list ? (
        res.error ? (
          <ErrorState title="Couldn't list the worktrees" error={res.error} onRetry={res.reload} size="compact" />
        ) : (
          <SkeletonText lines={4} className="gtree-diff__wait" />
        )
      ) : (
        <ul className="gtree-wt__list">
          {list.map((w) => {
            const here = thisBoard(w);
            const route = worktreeBoardRoute(w);
            return (
              <li key={w.path} className={cx("gtree-wt__item", here && "is-here")}>
                <div className="gtree-wt__top">
                  <span className="gtree-wt__name" title={w.path}>
                    {basename(w.path)}
                  </span>
                  <Badge tone={WORKTREE_TONE[w.kind]}>{w.label}</Badge>
                  {here && <span className="gtree-wt__here">this board</span>}
                </div>
                <p className="gtree-wt__meta">
                  <span className="mono">{w.branch ?? (w.head ? `${w.head.slice(0, 7)} (detached)` : "no commit")}</span>
                  {w.dirty === true && <span className="gtree-wt__dirty">changes</span>}
                  {w.dirty === null && <span className="gtree-wt__dirty">folder missing</span>}
                  {((w.ahead ?? 0) > 0 || (w.behind ?? 0) > 0) && (
                    <span>
                      {(w.ahead ?? 0) > 0 && `↑${w.ahead}`} {(w.behind ?? 0) > 0 && `↓${w.behind}`}
                    </span>
                  )}
                  {w.locked && <span title={w.locked}>locked</span>}
                  {w.prunable && <span title={w.prunable}>prunable</span>}
                </p>
                <p className="gtree-wt__path mono" title={w.path}>
                  {ltr(w.path)}
                </p>
                <div className="gtree-wt__acts">
                  {route && !here && (
                    <Button size="sm" variant="ghost" icon="board" disabled={busy} loading={work.busy === `board:${w.path}`} onClick={() => void openBoard(w)}>
                      Open board
                    </Button>
                  )}
                  {writable && w.kind !== "main" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="gtree-danger"
                      disabled={busy || !!w.removeRefusal || here}
                      title={here ? "This board's own worktree: remove it from the main board." : (w.removeRefusal ?? undefined)}
                      loading={work.busy === `remove:${w.path}`}
                      onClick={() => setRemove({ w, force: false })}
                    >
                      Remove
                    </Button>
                  )}
                </div>
                {writable && w.kind !== "main" && (w.removeRefusal || here) && <p className="gtree-note">{here ? "This board's own worktree: remove it from the main board." : w.removeRefusal}</p>}
              </li>
            );
          })}
        </ul>
      )}
      {writable &&
        (adding ? (
          <NewWorktree work={work} mainPath={main?.path ?? null} onDone={added} />
        ) : (
          <Button size="sm" variant="ghost" icon="plus" className="gtree-wt__add" disabled={busy} onClick={() => setAdding(true)}>
            New worktree
          </Button>
        ))}
      {remove && (
        <ConfirmDialog
          open
          danger
          title={remove.force ? `Force-remove ${basename(remove.w.path)}?` : `Remove the worktree ${basename(remove.w.path)}?`}
          confirmLabel={remove.force ? "Force remove" : "Remove"}
          busy={work.busy === `remove:${remove.w.path}`}
          onClose={() => setRemove(null)}
          onConfirm={() => void doRemove(remove.w, remove.force)}
        >
          {remove.force ? (
            <p>
              git refused: the worktree has uncommitted changes or checked-out submodules. --force deletes them with the folder, and nothing brings them back. Commit or stash them there first if you want to keep them.
            </p>
          ) : (
            <p>
              Its folder <span className="mono">{remove.w.path}</span> is deleted (git worktree remove); its branch {remove.w.branch ? <span className="mono">{remove.w.branch}</span> : null} stays. Its board, if it has one, is archived.
            </p>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}

function NewWorktree({ work, mainPath, onDone }: { work: GitWork; mainPath: string | null; onDone: (added: boolean) => void }) {
  const { slug, page } = work;
  const branches = useFetch(() => api.pageGitBranches(slug, page.id), [slug, page.id]);
  const [mode, setMode] = useState<"existing" | "new">("new");
  const [existing, setExisting] = useState("");
  const [name, setName] = useState("");
  const [from, setFrom] = useState("");
  const [path, setPath] = useState("");
  const [openBoard, setOpenBoard] = useState(true);
  const busy = !!work.busy;
  const isMain = work.status?.checkout.kind === "main";

  const list = branches.data;
  const free = list ? filterBranches(list, "") : null;
  const options = free
    ? [
        { group: "Local", options: free.local.filter((b) => !b.worktree).map((b) => ({ value: b.name, label: b.name })) },
        // An existing remote branch is named without its remote: git worktree add makes the tracking branch.
        { group: "Remote", options: free.remote.map((b) => ({ value: b.name.slice(b.name.indexOf("/") + 1), label: b.name })) },
      ].filter((g) => g.options.length > 0)
    : [];
  const branch = mode === "new" ? name.trim() : existing;
  const nameOk = mode === "existing" || (list ? newBranchName(name, list) !== null : name.trim() !== "");
  const pathError = path.trim() && !/^(\/|[A-Za-z]:[\\/])/.test(path.trim()) ? "Give an absolute path (or leave it empty for the default)." : null;
  const fallback = mainPath && branch ? defaultWorktreePath(mainPath, branch) : "Beside the repository";
  const ready = !!branch && nameOk && !pathError;
  // git worktree add runs in the main checkout, so an empty From is its HEAD: another checkout's board sends its own.
  const head = isMain ? null : (work.status?.head ?? null);
  const fromHint = isMain || head ? "A branch, tag or commit; empty: this checkout's HEAD." : "A branch, tag or commit; empty: the main checkout's HEAD.";

  const submit = async () => {
    const input = mode === "new" ? { branch, create: true, from: from.trim() || head || undefined, path: path.trim() || undefined, openBoard } : { branch, path: path.trim() || undefined, openBoard };
    const added = await work.act("worktree:add", () => api.addWorktree(slug, input), {
      error: "Couldn't add the worktree",
      result: (v) => v.result,
      apply: isMain,
      success: (v) => (v.result.ok ? `Added the worktree ${basename(v.worktree?.path ?? (path.trim() || fallback))}` : null),
    });
    if (!added?.result.ok) return;
    onDone(true);
    if (added.page) {
      void loadPages(slug);
      navigate(paths.page(slug, added.page, { panel: "git" }));
    }
  };

  return (
    <form
      className="gtree-wt__new"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && !busy) void submit();
      }}
    >
      <Segmented<"existing" | "new">
        size="sm"
        label="Branch of the new worktree"
        value={mode}
        onChange={setMode}
        items={[
          { id: "new", label: "New branch" },
          { id: "existing", label: "Existing branch" },
        ]}
      />
      {mode === "new" ? (
        <>
          <TextField size="sm" mono label="Branch name" placeholder="fix/checkout-total" value={name} onChange={(e) => setName(e.target.value)} error={name.trim() && !nameOk ? "Not a new branch name (it exists, or git would refuse it)." : undefined} />
          <TextField size="sm" mono label="From" placeholder={head ? (work.status?.branch ?? shortSha(head)) : "HEAD"} hint={fromHint} value={from} onChange={(e) => setFrom(e.target.value)} />
        </>
      ) : !list ? (
        branches.error ? <ErrorState title="Couldn't list the branches" error={branches.error} onRetry={branches.reload} size="compact" /> : <SkeletonText lines={1} />
      ) : (
        <Select size="sm" label="Branch" value={existing} onChange={(e) => setExisting(e.target.value)} options={[{ value: "", label: options.length ? "Pick a branch" : "Every branch is checked out somewhere", disabled: true }, ...options]} />
      )}
      <TextField size="sm" mono label="Folder" placeholder={fallback} value={path} onChange={(e) => setPath(e.target.value)} error={pathError ?? undefined} hint={path.trim() ? undefined : "Empty: the default shown, beside the repository."} />
      <Checkbox label="Open its board" description="A board of its own, captured as it is (uncommitted edits included)." checked={openBoard} onChange={setOpenBoard} />
      <div className="gtree-wt__new-bar">
        <Button size="sm" variant="ghost" disabled={work.busy === "worktree:add"} onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button type="submit" size="sm" variant="primary" icon="plus" disabled={!ready || (busy && work.busy !== "worktree:add")} loading={work.busy === "worktree:add"}>
          Add worktree
        </Button>
      </div>
      {work.busy === "worktree:add" && <p className="gtree-note" role="status">git worktree add is checking out the branch: a large repository (or a hook) takes a while.</p>}
    </form>
  );
}
