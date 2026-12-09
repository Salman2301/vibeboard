// What the Git panel shows for a pull that did not simply work (docs/plans/core-flow-redesign.md, decision 26): one
// callout per kind of failure with the actions that fix it, git's own text in a disclosure, and the files as buttons that
// open the code viewer. Stash, pull and reapply is the primary action when edits or untracked files are in the way;
// a diverged branch offers rebase or merge (both ask first); sign-in and network failures offer the command and a retry;
// every case offers Fix with AI. The daemon classified the failure (src/pages/gitwork.ts classifyPull).
import { useState } from "react";
import type { PullMode } from "../../../src/shared/gitfix";
import { api } from "../api";
import { gitApi } from "../api/git";
import { openCode } from "../code/store";
import { Button, Callout, ConfirmDialog, copyText, plural, toast } from "../ui";
import { loadPageGit, useFetch } from "../work/data";
import { pullWasNoop } from "./model";
import { FilePath, linkPaths } from "./parts";
import { discardToast, type GitOutput, type GitWork } from "./state";

const MORE = 6;

/** The callout for a pull's answer kept in the panel (`output.pull` is set). */
export function PullRecovery({ work, output }: { work: GitWork; output: GitOutput }) {
  const s = work.status!;
  const { slug, page } = work;
  const info = output.pull ?? {};
  const failure = info.failure;
  const [ask, setAsk] = useState<"rebase" | "merge" | "discard" | "drop" | null>(null);
  const [all, setAll] = useState(false);
  const busy = !!work.busy;
  const writable = s.checkout.writable;
  const upstream = failure?.upstream ?? s.upstream ?? "the upstream";
  const files = failure?.files ?? [];
  const conflicted = s.files.filter((f) => f.conflicted).map((f) => f.path);
  // The stash a pull put aside and could not reapply: found by the name the daemon gave it.
  const stashes = useFetch(info.stashKept ? () => api.pageGitStashes(slug, page.id) : null, [slug, page.id, work.version]);
  const kept = stashes.data?.find((e) => /before pull/.test(e.message)) ?? null;

  const pullWith = async (mode: PullMode | undefined, confirm = false) => {
    const done = await work.act("pull", () => gitApi.pull(slug, page.id, { mode, confirm: confirm || undefined }), {
      error: "The pull was refused",
      success: (r) => (r.ok && !r.stashKept ? (pullWasNoop(r.output) ? null : `Pulled ${upstream} into ${s.branch}`) : null),
      keepOutput: true,
    });
    if (done?.ok && pullWasNoop(done.output)) toast.info("Already up to date");
    if (done && page.kind === "work") void loadPageGit(slug, page.id);
    return done;
  };
  const fixIt = async () => {
    const thread = await work.act("fix", () => gitApi.fix(slug, page.id, { action: "pull", output: output.text }), {
      error: "Couldn't start the thread",
      result: () => null,
      success: (t) => `Thread #${t.number} is fixing this`,
    });
    if (thread) work.reload();
  };
  const discardThenPull = async () => {
    const d = await work.act("discard", () => api.pageGitDiscard(slug, page.id, { paths: files, side: "all", confirm: true }), { error: "Couldn't discard the edits" });
    setAsk(null);
    if (!d) return;
    if (d.ok) discardToast(slug, page.id, `Discarded your edits to ${plural(files.length, "file")}`, d);
    if (d.ok) await pullWith(undefined);
  };
  const copyCommand = async () => {
    const command = `git -C "${s.checkout.path ?? "."}" pull --ff-only`;
    if (await copyText(command)) toast.success("Command copied");
  };

  const fixButton = writable && (
    <Button size="sm" variant="ghost" icon="sparkle" disabled={busy} loading={work.busy === "fix"} onClick={() => void fixIt()} title="A thread works on it in this checkout">
      Fix with AI
    </Button>
  );
  const retry = (
    <Button size="sm" variant="primary" icon="refresh" disabled={busy} loading={work.busy === "pull"} onClick={() => void pullWith(undefined)}>
      Retry
    </Button>
  );
  const stashPull = (
    <Button size="sm" variant="primary" icon="git-merge" disabled={busy || !writable} loading={work.busy === "pull"} onClick={() => void pullWith("stash")} title="Put your edits aside, pull, then put them back">
      Stash, pull and reapply
    </Button>
  );

  let tone: "warning" | "error" | "success" = "warning";
  let title = "The pull was refused.";
  let body: React.ReactNode = null;
  let actions: React.ReactNode = null;
  if (info.stashKept) {
    title = "Pulled, but your edits clash with the new commits.";
    body = "Your stash is kept. Open the conflicted files to settle them.";
    actions = (
      <>
        <Button size="sm" variant="primary" icon="code" disabled={!conflicted.length} onClick={() => openCode({ path: conflicted[0]! })}>
          Open conflicted files
        </Button>
        <Button size="sm" variant="ghost" icon="trash" disabled={busy || !kept} onClick={() => setAsk("drop")} title={kept ? "Throw the kept stash away" : "Looking for the stash"}>
          Drop the stash…
        </Button>
      </>
    );
  } else if (failure?.kind === "local-changes") {
    title = `Your edits to ${plural(files.length, "file")} would be overwritten.`;
    body = info.restored ? "Your edits are back as they were." : `${upstream} changes ${files.length === 1 ? "it" : "them"} too.`;
    actions = (
      <>
        {stashPull}
        {fixButton}
        <Button size="sm" variant="ghost" icon="trash" disabled={busy || !writable} onClick={() => setAsk("discard")}>
          Discard them…
        </Button>
      </>
    );
  } else if (failure?.kind === "untracked-in-way") {
    title = `${plural(files.length, "untracked file")} ${files.length === 1 ? "is" : "are"} in the way.`;
    body = info.restored ? "Your files are back as they were." : `${upstream} adds ${files.length === 1 ? "a file" : "files"} with the same ${files.length === 1 ? "name" : "names"}.`;
    actions = (
      <>
        {stashPull}
        {fixButton}
      </>
    );
  } else if (failure?.kind === "diverged") {
    title = `This branch and ${upstream} have each moved on.`;
    body = `${plural(failure.ahead, "commit")} here, ${plural(failure.behind, "commit")} there.${info.restored ? " Your edits are back as they were." : ""}`;
    actions = (
      <>
        <Button size="sm" variant="primary" icon="git-merge" disabled={busy || !writable} onClick={() => setAsk("rebase")}>
          Rebase my {plural(failure.ahead, "commit")}
        </Button>
        <Button size="sm" variant="secondary" disabled={busy || !writable} onClick={() => setAsk("merge")}>
          Merge
        </Button>
        {fixButton}
      </>
    );
  } else if (failure?.kind === "auth" || failure?.kind === "network") {
    title = failure.kind === "auth" ? "Git could not sign in to the remote." : "Git could not reach the remote.";
    body = failure.kind === "auth" ? "Check your credentials or SSH key, then retry." : "Check your connection, then retry.";
    tone = "error";
    actions = (
      <>
        {retry}
        <Button size="sm" variant="ghost" icon="copy" onClick={() => void copyCommand()}>
          Copy command
        </Button>
        {fixButton}
      </>
    );
  } else {
    tone = "error";
    actions = (
      <>
        {retry}
        {fixButton}
      </>
    );
  }

  const shown = all ? files : files.slice(0, MORE);
  const list = info.stashKept ? conflicted : files;
  return (
    <>
      <Callout tone={tone} icon={info.stashKept ? "warning" : undefined} title={title} actions={actions} className="gtree-callout gtree-recovery">
        {body && <p className="gtree-recovery__body">{body}</p>}
        {list.length > 0 && (
          <ul className="gtree-recovery__files">
            {(info.stashKept ? list.slice(0, MORE) : shown).map((path) => (
              <li key={path}>
                <FilePath path={path} onOpen={() => openCode({ path })} />
              </li>
            ))}
            {!info.stashKept && files.length > shown.length && (
              <li>
                <button type="button" className="gtree-recovery__more" onClick={() => setAll(true)}>
                  +{files.length - shown.length} more
                </button>
              </li>
            )}
          </ul>
        )}
        {output.text && (
          <details className="gtree-recovery__raw" open={!info.stashKept && (!failure || failure.kind === "other")}>
            <summary>What git said</summary>
            <pre tabIndex={0}>{linkPaths(output.text, [...files, ...conflicted])}</pre>
          </details>
        )}
        <button type="button" className="gtree-recovery__dismiss" onClick={work.clearOutput}>
          Dismiss
        </button>
      </Callout>
      <ConfirmDialog
        open={ask === "rebase" || ask === "merge"}
        onClose={() => setAsk(null)}
        title={ask === "rebase" ? `Rebase ${plural(failure?.ahead ?? 0, "commit")} onto ${upstream}?` : `Merge ${upstream} into ${s.branch ?? "this branch"}?`}
        confirmLabel={ask === "rebase" ? "Rebase" : "Merge"}
        busy={work.busy === "pull"}
        onConfirm={async () => {
          const mode = ask as "rebase" | "merge";
          await pullWith(mode, true);
          setAsk(null);
        }}
      >
        {ask === "rebase"
          ? "Your commits are replayed on top of the upstream, so they get new hashes. If one clashes, you settle it here and continue."
          : "A merge commit joins the two histories. If files clash, you settle them here and continue."}
      </ConfirmDialog>
      <ConfirmDialog
        open={ask === "discard"}
        danger
        onClose={() => setAsk(null)}
        title={`Discard your edits to ${plural(files.length, "file")}?`}
        confirmLabel="Discard and pull"
        busy={work.busy === "discard" || work.busy === "pull"}
        onConfirm={() => discardThenPull()}
      >
        <p>
          {files.slice(0, 8).join(", ")}
          {files.length > 8 ? `, and ${files.length - 8} more` : ""} go back to the last commit, then the pull runs. Undo brings them back for 14 days.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={ask === "drop"}
        danger
        onClose={() => setAsk(null)}
        title="Drop the kept stash?"
        confirmLabel="Drop it"
        busy={work.busy === "stash-drop"}
        onConfirm={async () => {
          if (kept) await work.act("stash-drop", () => api.pageGitStashAction(slug, page.id, kept.sha, "drop", { confirm: true }), { error: "Couldn't drop the stash", success: "Dropped the stash" });
          setAsk(null);
          work.clearOutput();
        }}
      >
        Your edits in it are gone for good. Settle the conflicted files first if you still need them.
      </ConfirmDialog>
    </>
  );
}
