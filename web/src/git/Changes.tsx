// The Git tab's Changes: the checkout's working tree in the groups `git status` shows (Conflicted, Staged, Unstaged,
// Untracked; lazygit's colours), each file with what it offers on its side (model.ts fileActions): stage or unstage,
// discard (confirmed, with Undo in the toast), ignore, open in the code viewer (an inline button, ⌘-click, or Open to
// resolve for a conflict, which also offers Keep <branch> for each side), open in the editor, the screens it makes stale, and its diff on
// that side with per-hunk Stage / Unstage / Discard. Hunks are named by the daemon's ids (matchHunks), never rebuilt
// here. A read-only checkout shows the same lists and diffs with no action.
import { useMemo, useState } from "react";
import type { DiffSide, DiscardSide, WorkingFile } from "../../../src/shared/types";
import { api } from "../api";
import { gitApi } from "../api/git";
import { Button, Callout, ConfirmDialog, DiffTable, ErrorState, IconButton, Menu, SkeletonText, cx, groupHunks, matchHunks, parseUnifiedDiff, plural, type DiffHunkLines, type MenuItem } from "../ui";
import { openCode } from "../code/store";
import { useFetch, type Editors } from "../work/data";
import { FILE_GROUPS, basename, conflictNote, discardCopy, fileActions, fileLetter, groupWorkingFiles, kindWords, lastLine, resolveChoices, screensSummary, type FileGroup } from "./model";
import { FilePath, ScreenChips, Section, useScreenTitle } from "./parts";
import { discardToast, type GitWork } from "./state";

/** Files a group shows before "Show all" (status lists up to 5,000). */
const SHOWN = 200;

export function Changes({ work, editors }: { work: GitWork; editors: Editors }) {
  const s = work.status!;
  const groups = useMemo(() => groupWorkingFiles(s.files), [s.files]);
  const [open, setOpen] = useState<string | null>(null);
  const [whole, setWhole] = useState<ReadonlySet<FileGroup>>(new Set());
  const titleOf = useScreenTitle();
  const writable = s.checkout.writable;
  const busy = !!work.busy;
  const staged = groups.staged.length;
  const toStage = groups.unstaged.length + groups.untracked.length;
  const stale = screensSummary(s.affectedScreens, titleOf);

  const conflicted = groups.conflicted.length;
  // During a merge everything but the conflicted files: the daemon leaves those as they are, and says so.
  const stageAll = () => work.act("stage", () => api.pageGitStage(work.slug, work.page.id, { all: true }), { error: "Couldn't stage everything", success: (r) => (conflicted ? lastLine(r.output) || null : null) });
  const unstageAll = () => work.act("unstage", () => api.pageGitUnstage(work.slug, work.page.id, { all: true }), { error: "Couldn't unstage everything" });

  return (
    <Section
      id="changes"
      title="Changes"
      count={s.files.length + s.omittedFiles}
      aside={
        writable && (
          <>
            {toStage > 0 && (
              <Button
                size="sm"
                variant="ghost"
                icon="plus"
                disabled={busy}
                loading={work.busy === "stage"}
                title={conflicted ? "Stages every change but the conflicted files: mark each of those resolved on its own." : undefined}
                onClick={() => void stageAll()}
              >
                Stage all
              </Button>
            )}
            {staged > 0 && (
              <Button size="sm" variant="ghost" icon="minus" disabled={busy} loading={work.busy === "unstage"} onClick={() => void unstageAll()}>
                Unstage all
              </Button>
            )}
          </>
        )
      }
    >
      {() => (
        <>
          {s.files.length === 0 ? (
            <p className="gtree-clean">Nothing to commit: the working tree is clean.</p>
          ) : (
            FILE_GROUPS.map((g) => {
              const list = groups[g.id];
              if (!list.length) return null;
              return (
                <div key={g.id} className="gtree-work">
                  <h4 className={cx("gtree-label", `gtree-label--${g.id}`)}>
                    {g.label} <span className="gtree-label__n">{list.length}</span>
                  </h4>
                  <ul className="gtree-files">
                    {(whole.has(g.id) ? list : list.slice(0, SHOWN)).map((f) => {
                      const id = `${g.id}:${f.path}`;
                      return <FileRow key={id} work={work} file={f} group={g.id} side={g.side} editors={editors} open={open === id} onToggle={() => setOpen(open === id ? null : id)} />;
                    })}
                  </ul>
                  {list.length > SHOWN && !whole.has(g.id) && (
                    <Button size="sm" variant="ghost" icon="chevron-down" className="gtree-showall" onClick={() => setWhole(new Set([...whole, g.id]))}>
                      Show all {list.length}
                    </Button>
                  )}
                </div>
              );
            })
          )}
          {s.omittedFiles > 0 && <p className="gtree-note">{plural(s.omittedFiles, "more file")} not listed (at most 5,000 are): use git status in a terminal for the rest.</p>}
          {stale.count > 0 && (
            <p className="gtree-note" title={stale.full}>
              Makes {plural(stale.count, "screen")} stale: {stale.text}.
            </p>
          )}
        </>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- one file

function FileRow({ work, file, group, side, editors, open, onToggle }: { work: GitWork; file: WorkingFile; group: FileGroup; side: DiffSide; editors: Editors; open: boolean; onToggle: () => void }) {
  const writable = work.status!.checkout.writable;
  const acts = fileActions(file, group, writable);
  const [discard, setDiscard] = useState<DiscardSide | null>(null);
  const name = basename(file.path);
  const busy = !!work.busy;
  const titleOf = useScreenTitle();
  const screens = screensSummary(file.screens, titleOf);
  const words = kindWords(file, group);
  const { slug, page } = work;

  const stage = () => work.act(`stage:${file.path}`, () => api.pageGitStage(slug, page.id, { paths: [file.path] }), { error: group === "conflicted" ? `Couldn't mark ${name} resolved` : `Couldn't stage ${name}` });
  const unstage = () => work.act(`unstage:${file.path}`, () => api.pageGitUnstage(slug, page.id, { paths: [file.path] }), { error: `Couldn't unstage ${name}` });
  const ignore = (pattern: "file" | "folder" | "extension", local: boolean) =>
    work.act(`ignore:${file.path}`, () => api.pageGitIgnore(slug, page.id, { path: file.path, pattern, local }), { error: `Couldn't ignore ${name}`, success: (r) => (r.ok ? r.output : null) });

  const resolveTo = (take: "ours" | "theirs") =>
    work.act(`resolve:${file.path}`, () => gitApi.resolve(slug, page.id, { path: file.path, take }), { error: `Couldn't settle ${name}`, success: (r) => (r.ok ? `${name} is settled: mark it resolved to stage it` : null) });
  const menu: MenuItem[] = [];
  if (group === "conflicted" && writable) {
    for (const c of resolveChoices(file, work.status!.conflictSides)) menu.push({ id: `keep-${c.take}`, label: c.label, hint: c.hint, icon: "check", disabled: busy, onSelect: () => void resolveTo(c.take) });
    menu.push({ type: "separator", id: "sep-keep" });
  }
  if (acts.open) {
    menu.push({ id: "view", label: group === "conflicted" ? "Open to resolve" : "Open in the code viewer", icon: "code", onSelect: () => openCode({ path: file.path }) });
    menu.push({ id: "open", label: "Open in editor", icon: "external", disabled: !editors.current, hint: editors.current ? undefined : "T3 lists no editor", onSelect: () => void editors.open(file.path) });
  }
  if (acts.ignore.length) {
    if (menu.length) menu.push({ type: "separator", id: "sep" });
    for (const [i, o] of acts.ignore.entries()) menu.push({ id: `ignore-${i}`, label: o.label, hint: o.hint, icon: "eye-off", disabled: busy, onSelect: () => void ignore(o.pattern, o.local) });
  }

  const copy = discard ? discardCopy(file, discard) : null;
  return (
    <li className={cx("gtree-file gtree-file--work", open && "is-open")}>
      <div className="gtree-file__row">
        <button
          type="button"
          className="gtree-file__main"
          aria-expanded={open}
          onClick={(e) => (acts.open && (e.metaKey || e.ctrlKey) ? openCode({ path: file.path }) : onToggle())}
          title={`${file.origPath ? `${file.origPath} → ` : ""}${file.path}: ${words}${acts.open ? " (⌘-click opens it in the code viewer)" : ""}`}
        >
          <span className={cx("gtree-st", `gtree-st--${group}`)} aria-label={words}>
            {fileLetter(file, group)}
          </span>
          <FilePath path={file.path} from={file.origPath} />
          {screens.count > 0 && (
            <span className="gtree-file__screens" title={`Makes ${plural(screens.count, "screen")} stale: ${screens.full}`} aria-label={`${plural(screens.count, "screen")} stale`}>
              {screens.count}
            </span>
          )}
        </button>
        {(acts.stage || acts.resolve || acts.unstage || acts.discard || acts.open || menu.length > 0) && (
          <span className="gtree-file__acts">
            {acts.open && <IconButton icon="code" label={group === "conflicted" ? `Open ${name} to resolve` : `Open ${name} in the code viewer`} size="sm" onClick={() => openCode({ path: file.path })} />}
            {acts.resolve && <IconButton icon="check" label={`Mark ${name} resolved (git add)`} size="sm" disabled={busy} loading={work.busy === `stage:${file.path}`} onClick={() => void stage()} />}
            {acts.stage && <IconButton icon="plus" label={`Stage ${name}`} size="sm" disabled={busy} loading={work.busy === `stage:${file.path}`} onClick={() => void stage()} />}
            {acts.unstage && <IconButton icon="minus" label={`Unstage ${name}`} size="sm" disabled={busy} loading={work.busy === `unstage:${file.path}`} onClick={() => void unstage()} />}
            {acts.discard && (
              <IconButton
                icon={acts.discard === "untracked" ? "trash" : "undo"}
                label={acts.discard === "untracked" ? `Delete ${name}` : acts.discard === "unstaged" ? `Discard the unstaged changes to ${name}` : `Discard every change to ${name}`}
                size="sm"
                disabled={busy}
                loading={work.busy === `discard:${file.path}`}
                onClick={() => setDiscard(acts.discard)}
              />
            )}
            {menu.length > 0 && <Menu label={`More for ${name}`} items={menu} width={280} trigger={(p) => <IconButton {...p} icon="more" label={`More for ${name}`} size="sm" tooltip={false} />} />}
          </span>
        )}
      </div>
      {open && <FileDetail work={work} file={file} group={group} side={side} />}
      {copy && discard && (
        <ConfirmDialog
          open
          danger
          title={copy.title}
          confirmLabel={copy.confirm}
          busy={work.busy === `discard:${file.path}`}
          onClose={() => setDiscard(null)}
          onConfirm={async () => {
            const r = await work.act(`discard:${file.path}`, () => api.pageGitDiscard(slug, page.id, { paths: [file.path], side: discard, confirm: true }), { error: `Couldn't discard ${name}` });
            setDiscard(null);
            // A discard that stopped half way still answers the undo of what it did.
            if (r?.ok || r?.undo) discardToast(slug, page.id, !r.ok ? `Undo what the discard of ${name} did` : discard === "untracked" ? `Deleted ${name}` : `Discarded ${name}`, r);
          }}
        >
          <p>{copy.body}</p>
          {copy.warning && (
            <Callout tone="warning" icon="warning" className="gtree-callout">
              {copy.warning}
            </Callout>
          )}
        </ConfirmDialog>
      )}
    </li>
  );
}

/** The file's diff on its side (compact, one number column), its screens, and its hunks' actions. */
function FileDetail({ work, file, group, side }: { work: GitWork; file: WorkingFile; group: FileGroup; side: DiffSide }) {
  const { slug, page } = work;
  const res = useFetch(() => api.pageGitDiff(slug, page.id, file.path, side), [slug, page.id, file.path, side, work.version]);
  const diff = res.data;
  const parsed = useMemo(() => (diff && !diff.binary ? (parseUnifiedDiff(diff.diff)[0] ?? null) : null), [diff]);
  const hunks = useMemo(() => (parsed && diff ? matchHunks(groupHunks(parsed), diff.hunkable ? diff.hunks : []) : []), [parsed, diff]);
  const acts = fileActions(file, group, work.status!.checkout.writable);
  const [discard, setDiscard] = useState<DiffHunkLines | null>(null);
  const busy = !!work.busy;
  const name = basename(file.path);
  // The code viewer reads the checkout's working tree: any file the panel lists can open there.
  const canOpen = acts.open;

  const hunk = (h: DiffHunkLines, action: "stage" | "unstage" | "discard") =>
    work.act(`hunk:${h.id}`, () => api.pageGitHunk(slug, page.id, { path: file.path, side, hunk: h.id!, action, ...(action === "discard" ? { confirm: true } : {}) }), {
      error: action === "stage" ? "Couldn't stage the hunk" : action === "unstage" ? "Couldn't unstage the hunk" : "Couldn't discard the hunk",
    });

  const hunkActions = (i: number) => {
    const h = hunks[i];
    if (!h?.id) return null;
    const label = h.header.text.replace(/^(@@+ [^@]+@@+).*$/, "$1");
    return (
      <>
        {acts.hunks.stage && (
          <button type="button" className="gtree-hunk-btn" disabled={busy} aria-label={`Stage the hunk ${label}`} onClick={() => void hunk(h, "stage")}>
            Stage
          </button>
        )}
        {acts.hunks.unstage && (
          <button type="button" className="gtree-hunk-btn" disabled={busy} aria-label={`Unstage the hunk ${label}`} onClick={() => void hunk(h, "unstage")}>
            Unstage
          </button>
        )}
        {acts.hunks.discard && (
          <button type="button" className="gtree-hunk-btn is-danger" disabled={busy} aria-label={`Discard the hunk ${label}`} onClick={() => setDiscard(h)}>
            Discard
          </button>
        )}
      </>
    );
  };

  return (
    <div className="gtree-filedetail">
      {(file.screens.length > 0 || canOpen) && (
        <div className="gtree-filedetail__bar">
          <ScreenChips ids={file.screens} />
          {canOpen && (
            <Button size="sm" variant="ghost" icon="code" className="gtree-filedetail__open" onClick={() => openCode({ path: file.path, line: parsed?.lines.find((l) => l.kind === "add" || l.kind === "del")?.newNo ?? parsed?.lines.find((l) => l.newNo !== null)?.newNo ?? null })}>
              Open
            </Button>
          )}
        </div>
      )}
      {!diff ? (
        res.error ? (
          <ErrorState title="Couldn't read the diff" error={res.error} onRetry={res.reload} size="compact" />
        ) : (
          <SkeletonText lines={3} className="gtree-diff__wait" />
        )
      ) : diff.binary ? (
        <p className="gtree-diff__note">Binary file: no text diff.</p>
      ) : !parsed || parsed.lines.length === 0 ? (
        <p className="gtree-diff__note">{group === "conflicted" ? conflictNote(file) : file.submodule ? "A submodule: open it, or see its commits in a terminal." : "No content changes (a rename or a mode change)."}</p>
      ) : (
        <>
          {diff.truncated && <p className="gtree-diff__note">The diff is cut at 1.5 MB: act on the whole file.</p>}
          <DiffTable
            file={parsed}
            label={`Changes in ${file.path} (${side})`}
            numbers="one"
            className="gtree-diff"
            onLine={canOpen ? (line) => openCode({ path: file.path, line }) : undefined}
            lineLabel={(n) => `Open in the code viewer at line ${n}`}
            hunkActions={diff.hunkable && (acts.hunks.stage || acts.hunks.unstage || acts.hunks.discard) ? hunkActions : undefined}
          />
        </>
      )}
      {discard && (
        <ConfirmDialog
          open
          danger
          title={`Discard this hunk of ${name}?`}
          confirmLabel="Discard"
          busy={work.busy === `hunk:${discard.id}`}
          onClose={() => setDiscard(null)}
          onConfirm={async () => {
            const r = await hunk(discard, "discard");
            setDiscard(null);
            if (r?.ok || r?.undo) discardToast(slug, page.id, r.ok ? `Discarded a hunk of ${name}` : `Undo what the hunk discard did`, r);
          }}
        >
          <p>
            Its {plural(discard.additions, "added line")} and {plural(discard.deletions, "removed line")} ({discard.header.text.replace(/^(@@+ [^@]+@@+).*$/, "$1")}) are thrown away; the rest of the file stays. Undo brings it back for 14 days.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
