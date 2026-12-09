// The Git tab's Submodules, shown only when the checkout has any (or the list failed): each one's path, the commit
// the superproject records against the one checked out, its state (not checked out, other commit, conflict), edits
// inside, and the apps whose inputs reach into it; Init & update for one not checked out, Update to recorded
// (confirmed: its HEAD moves, its commits stay in its reflog) for one on another commit. Nested submodules update
// through their parent.
import { useState } from "react";
import type { SubmoduleEntry } from "../../../src/shared/types";
import { api } from "../api";
import { Badge, Button, ConfirmDialog, ErrorState, cx, shortSha } from "../ui";
import { useFetch } from "../work/data";
import { SUBMODULE_STATE, submoduleAction } from "./model";
import { Section } from "./parts";
import type { GitWork } from "./state";

export function Submodules({ work }: { work: GitWork }) {
  const s = work.status!;
  const { slug, page } = work;
  const [tick, setTick] = useState(0);
  // Read again when HEAD moves or a submodule's own status does.
  const changed = s.files
    .filter((f) => f.submodule)
    .map((f) => `${f.path}:${f.staged}:${f.unstaged}:${f.submodule!.commitChanged}:${f.submodule!.modified}:${f.submodule!.untracked}`)
    .join("|");
  const res = useFetch(() => api.pageGitSubmodules(slug, page.id), [slug, page.id, s.head, changed, tick]);
  const [confirm, setConfirm] = useState<SubmoduleEntry | null>(null);
  const list = res.data;
  // A failed list says so (a broken .gitmodules): the section hides only when the checkout has none.
  if (res.error && !list?.length)
    return (
      <Section id="submodules" title="Submodules">
        {() => <ErrorState title="Couldn't list the submodules" error={res.error} onRetry={res.reload} size="compact" />}
      </Section>
    );
  if (!list?.length) return null;
  const writable = s.checkout.writable;
  const busy = !!work.busy;

  const update = async (sub: SubmoduleEntry, confirmed: boolean) => {
    const action = submoduleAction(sub, writable);
    if (!action) return;
    await work.act(`submodule:${sub.path}`, () => api.pageGitUpdateSubmodules(slug, page.id, { paths: [sub.path], init: action.init || undefined, recursive: action.init || undefined, confirm: confirmed || undefined }), {
      error: `Couldn't update ${sub.path}`,
      success: (r) => (r.ok ? `${sub.path} is on its recorded commit` : null),
      onError: (err) => {
        // It moved off the recorded commit since the list was read.
        if (err.code !== "confirm_required") return false;
        setConfirm(sub);
        return true;
      },
    });
    setTick((n) => n + 1);
  };

  return (
    <Section id="submodules" title="Submodules" count={list.length}>
      {() => (
        <>
          <ul className="gtree-sub__list">
            {list.map((sub) => {
              const state = SUBMODULE_STATE[sub.state];
              const action = submoduleAction(sub, writable);
              const differs = sub.recorded && sub.checkedOut && sub.recorded !== sub.checkedOut;
              return (
                <li key={sub.path} className="gtree-sub__item">
                  <div className="gtree-wt__top">
                    <span className="gtree-wt__name mono" title={sub.url ?? sub.path}>
                      {sub.path}
                    </span>
                    <Badge tone={state.tone}>{state.label}</Badge>
                    {sub.dirty?.modified && <Badge tone="needs">modified inside</Badge>}
                    {sub.dirty?.untracked && <Badge tone="stale">untracked inside</Badge>}
                  </div>
                  <p className="gtree-wt__meta">
                    <span title={sub.recorded ?? undefined}>
                      recorded <span className="mono">{sub.recorded ? shortSha(sub.recorded) : "unknown"}</span>
                    </span>
                    {sub.checkedOut && (
                      <span className={cx(differs && "gtree-sub__differs")} title={sub.checkedOut}>
                        checked out <span className="mono">{shortSha(sub.checkedOut)}</span>
                      </span>
                    )}
                    {sub.branch && <span>tracks {sub.branch}</span>}
                  </p>
                  {sub.apps.length > 0 && <p className="gtree-note">Inputs of {sub.apps.join(", ")}: a new commit there makes their screens stale.</p>}
                  {sub.url === null && <p className="gtree-note">Nested: update it through its parent.</p>}
                  {action && (
                    <div className="gtree-wt__acts">
                      <Button size="sm" variant="ghost" icon="refresh" disabled={busy} loading={work.busy === `submodule:${sub.path}`} onClick={() => (action.confirm ? setConfirm(sub) : void update(sub, false))}>
                        {action.label}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {confirm && (
            <ConfirmDialog
              open
              title={`Check out the recorded commit in ${confirm.path}?`}
              confirmLabel="Update"
              busy={work.busy === `submodule:${confirm.path}`}
              onClose={() => setConfirm(null)}
              onConfirm={async () => {
                await update(confirm, true);
                setConfirm(null);
              }}
            >
              Its HEAD moves from {confirm.checkedOut ? shortSha(confirm.checkedOut) : "where it is"} to {confirm.recorded ? shortSha(confirm.recorded) : "the recorded commit"} (git submodule update); its commits stay in
              its reflog. git refuses when edits inside would be overwritten.
            </ConfirmDialog>
          )}
        </>
      )}
    </Section>
  );
}
