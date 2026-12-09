// The Git tab's commit box (writable checkouts): the message (subject, then the body), Suggest (a message for what is
// staged, from the daemon), Amend (prefills HEAD's message; a pushed HEAD confirms first) and Commit, disabled with
// the reason when there is nothing to commit. A commit is `git commit -F -` as the owner's own git: hooks run and
// signing applies, so it may wait (the box says so); git's refusal shows its output under the box.
import { useState } from "react";
import { api } from "../api";
import { Button, Checkbox, ConfirmDialog, TextArea, shortSha, toast } from "../ui";
import { commitBlocked, joinMessage } from "./model";
import { OutputBlock, Section } from "./parts";
import type { GitWork } from "./state";

/** Drafts per page, kept while the panel is closed (switching tabs, phone sheets) until the page reloads. */
const drafts = new Map<string, { message: string; amend: boolean; before: string }>();

export function CommitBox({ work }: { work: GitWork }) {
  const s = work.status!;
  const { slug, page } = work;
  const key = `${slug}/${page.id}`;
  const [draft, setDraftState] = useState(() => drafts.get(key) ?? { message: "", amend: false, before: "" });
  const [confirmAmend, setConfirmAmend] = useState(false);
  const setDraft = (next: typeof draft) => {
    drafts.set(key, next);
    setDraftState(next);
  };
  const blocked = commitBlocked(s, draft);
  const committing = work.busy === "commit";
  const busy = !!work.busy;

  const suggest = async () => {
    const m = await work.act("suggest", () => api.pageGitCommitMessage(slug, page.id, draft.amend), { error: "Couldn't suggest a message", result: () => null });
    if (m) setDraft({ ...draft, message: joinMessage(m.subject, m.body) });
  };
  const toggleAmend = async (on: boolean) => {
    if (!on) {
      setDraft({ message: draft.before, amend: false, before: "" });
      return;
    }
    const m = await work.act("suggest", () => api.pageGitCommitMessage(slug, page.id, true), { error: "Couldn't read the last commit's message", result: () => null });
    if (m) setDraft({ message: joinMessage(m.subject, m.body), amend: true, before: draft.message });
  };
  const commit = async (confirm: boolean) => {
    const message = draft.message.replace(/\s+$/, "");
    const r = await work.act("commit", () => api.pageGitCommit(slug, page.id, { message, amend: draft.amend || undefined, confirm: confirm || undefined }), {
      error: draft.amend ? "The amend was refused" : "The commit was refused",
      onError: (err) => {
        // HEAD is already pushed: amending rewrites published history.
        if (err.code !== "confirm_required" || !draft.amend) return false;
        setConfirmAmend(true);
        return true;
      },
    });
    if (!r?.ok) return;
    toast.success(draft.amend ? `Amended ${r.sha ? shortSha(r.sha) : "HEAD"}` : `Committed ${r.sha ? shortSha(r.sha) : ""}`.trim(), message.split("\n")[0]);
    setDraft({ message: "", amend: false, before: "" });
  };

  return (
    <Section id="commit" title={draft.amend ? "Amend the last commit" : "Commit"}>
      {() => (
        <div className="gtree-commit">
          <TextArea
            label="Commit message"
            hideLabel
            placeholder={draft.amend ? "Leave it as it is to keep HEAD's message" : "Subject on the first line, then a blank line and the body"}
            value={draft.message}
            onChange={(e) => setDraft({ ...draft, message: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !blocked && !busy) {
                e.preventDefault();
                void commit(false);
              }
            }}
            minRows={2}
            maxRows={10}
            mono
            disabled={committing}
          />
          <div className="gtree-commit__bar">
            <Checkbox label="Amend" checked={draft.amend} disabled={busy || !s.head} onChange={(v) => void toggleAmend(v)} />
            <Button size="sm" variant="ghost" icon="wand" disabled={busy} loading={work.busy === "suggest"} onClick={() => void suggest()}>
              Suggest
            </Button>
            <Button size="sm" variant="primary" icon="git-commit" className="gtree-commit__go" disabled={!!blocked || (busy && !committing)} loading={committing} onClick={() => void commit(false)}>
              {draft.amend ? "Amend" : "Commit"}
            </Button>
          </div>
          {committing ? (
            <p className="gtree-note" role="status">
              Committing: hooks run and signing applies (a key or password prompt may be waiting for you), so this can take a while.
            </p>
          ) : (
            blocked && <p className="gtree-note">{blocked}</p>
          )}
          {work.output?.key === "commit" && <OutputBlock output={work.output} onClose={work.clearOutput} />}
          <ConfirmDialog
            open={confirmAmend}
            onClose={() => setConfirmAmend(false)}
            danger
            title="Amend a pushed commit?"
            confirmLabel="Amend anyway"
            busy={committing}
            onConfirm={async () => {
              await commit(true);
              setConfirmAmend(false);
            }}
          >
            HEAD is already on a remote branch: amending rewrites published history, and pushing it then needs a force push (which vibeboard never does).
          </ConfirmDialog>
        </div>
      )}
    </Section>
  );
}
