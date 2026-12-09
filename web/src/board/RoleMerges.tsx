// Merge as role variants (decision 12): screens whose ids differ only by a role prefix and share a route
// ("owner-dashboard", "member-dashboard") are offered as one screen with role variants. The board asks the daemon
// (GET role-merges) when its screens change, shows the first suggestion the owner has not dismissed in a banner,
// and Merge launches a merge-roles task: it rewrites the role flows as one; history and comments move when the
// task is applied. Dismissed suggestions are remembered per project on this machine.
import { useEffect, useState } from "react";
import type { RoleMerge } from "../../../src/shared/types";
import { api } from "../api";
import { action } from "../state";
import { ConfirmDialog, Icon, IconButton, toast } from "../ui";
import { readLocal, writeLocal } from "./model";
import { mergeId, mergeText, roleName, type RoleTitles } from "./variants";

/**
 * The merge suggestions of a project's screens (owner, not in time travel): fetched again only when `screens`
 * (the board's screen ids) changes, so a board refresh that keeps its screens costs nothing.
 */
export function useRoleMerges(slug: string, enabled: boolean, screens: string): RoleMerge[] {
  const [merges, setMerges] = useState<RoleMerge[]>([]);
  useEffect(() => {
    if (!enabled || !screens) return setMerges([]);
    let live = true;
    // A daemon without role merges (or a failed request) suggests nothing: this is a hint, never an error.
    api.roleMerges(slug).then(
      (list) => live && setMerges(list),
      () => live && setMerges([]),
    );
    return () => {
      live = false;
    };
  }, [slug, enabled, screens]);
  return merges;
}

const dismissedKey = (slug: string) => `vibeboard:role-merges:${slug}:dismissed`;

/** The board's banner for the first suggestion not dismissed, and the confirmation that launches the task. */
export function RoleMergeBanner({ slug, merges, titles }: { slug: string; merges: RoleMerge[]; titles?: RoleTitles }) {
  const [dismissed, setDismissed] = useState<string[]>(() => readLocal(dismissedKey(slug), []));
  const [confirm, setConfirm] = useState<RoleMerge | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setDismissed(readLocal(dismissedKey(slug), [])), [slug]);
  const open = merges.filter((m) => !dismissed.includes(mergeId(m)));
  const first = open[0] ?? null;
  const dismiss = (m: RoleMerge) => {
    const next = [...dismissed, mergeId(m)];
    writeLocal(dismissedKey(slug), next);
    setDismissed(next);
  };
  const launch = async (m: RoleMerge) => {
    setBusy(true);
    const t = await action(() => api.launchTask(slug, { kind: "merge-roles", merge: m }));
    setBusy(false);
    if (!t) return;
    setConfirm(null);
    dismiss(m);
    toast.success(`Thread #${t.number} is merging them into “${m.into}”`, "Review and apply it like any thread: history and comments move when you apply it.");
  };
  const shown = confirm ?? first;
  return (
    <>
      {first && (
        <div className="board-banner board-banner--merge" role="status">
          <Icon name="git-merge" size={14} />
          <span className="board-banner__text" title={first.reason}>
            {mergeText(first)}
            {open.length > 1 && <span className="board-banner__more"> · {open.length - 1} more</span>}
          </span>
          <button type="button" onClick={() => setConfirm(first)}>
            Merge as role variants
          </button>
          <IconButton icon="x" label="Not one screen: dismiss" size="sm" onClick={() => dismiss(first)} />
        </div>
      )}
      {shown && (
        <ConfirmDialog
          open={!!confirm}
          onClose={() => !busy && setConfirm(null)}
          onConfirm={() => confirm && void launch(confirm)}
          busy={busy}
          title={`Merge into “${shown.into}”?`}
          confirmLabel="Merge with T3"
        >
          <p className="role-merge__what">
            They become one screen, <code>{shown.into}</code>, captured once per role ({shown.reason}). A thread rewrites their flows as one flow
            that signs in as each role; review and apply it like any thread.
          </p>
          <ul className="role-merge__list">
            {shown.members.map((x, i) => (
              <li key={x.screenId}>
                <code>{x.screenId}</code> → as {roleName(x.role, titles)}
                {i === 0 ? " (the flow's own role)" : ""}
              </li>
            ))}
          </ul>
          <p className="role-merge__what">When you apply it, each screen's versions and comments move to its role on the merged screen, and the old ids keep working.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
