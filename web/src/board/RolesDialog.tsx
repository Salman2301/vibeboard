// Roles… (the screen menu, owner): which roles a screen is captured as, and which one it shows first and opens as
// (decisions 9 and 10). The ticks are the screen's own (Screen.roles); Follow the flow drops them so the owner
// flow's `vibeboard-roles` header decides again. Saved with PUT /screens/:id/roles; they take effect on the next
// capture. Rendered once by the screen menu's host; openRolesDialog(slug, screen) opens it.
import { useContext, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import type { Account, BoardScreen, ScreenRoles } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { action, refreshBoardsOf, useProjectId } from "../state";
import { Button, Checkbox, Dialog, ErrorState, Select, SkeletonText, toast } from "../ui";
import { BoardContext } from "./context";
import { editorRoles, roleName, rolesChanged, rolesDraft, rolesInput, signsInTo, toggleTick, type RolesDraft } from "./variants";

interface RolesTarget {
  slug: string;
  screen: BoardScreen;
}

const useRolesDialog = create<{ target: RolesTarget | null }>()(() => ({ target: null }));

export function openRolesDialog(slug: string, screen: BoardScreen): void {
  if (screen.variants) useRolesDialog.setState({ target: { slug, screen } });
}

const close = () => useRolesDialog.setState({ target: null });

export function RolesDialog() {
  const target = useRolesDialog((s) => s.target);
  // Keep the text while the dialog animates out.
  const last = useRef(target);
  if (target) last.current = target;
  const t = target ?? last.current;
  const ctx = useContext(BoardContext);
  const projectId = useProjectId(t?.slug);
  // The board may refresh while the dialog is open: read the screen's roles from it.
  const screen = t ? (ctx?.screens.get(t.screen.id) ?? t.screen) : null;
  const v = screen?.variants ?? null;
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<RolesDraft | null>(null);
  const [busy, setBusy] = useState<"save" | "reset" | null>(null);
  const load = (slug: string) => {
    setError(null);
    api.accounts(slug).then(setAccounts, (err: unknown) => setError(errorMessage(err)));
  };
  useEffect(() => {
    if (!target) return;
    const tv = target.screen.variants;
    setDraft(tv ? rolesDraft(tv) : null);
    setAccounts(null);
    setBusy(null);
    load(target.slug);
  }, [target]);
  if (!t || !screen || !v) return null;

  const titles = ctx?.board.roles ?? accounts ?? [];
  // Accounts of other apps are left out (the board refuses them); a role ticked already stays, with a hint.
  const list = editorRoles(accounts ?? [], v, screen.app);
  const flowRoles = ctx?.flows.get(screen.flowId)?.variantRoles ?? [];
  const save = async (input: { roles: string[] | null; primaryRole: string | null }, kind: "save" | "reset") => {
    setBusy(kind);
    const done = await action(() => api.setScreenRoles(t.slug, screen.id, input), { error: "Couldn't save the roles" });
    setBusy(null);
    if (!done) return;
    if (projectId) refreshBoardsOf(projectId);
    toast.success(kind === "reset" ? `${screen.title} follows its flow's roles again` : `Roles of ${screen.title} saved`, "They take effect on the next capture.");
    close();
  };

  return (
    <Dialog
      open={!!target}
      onClose={close}
      size="sm"
      icon="users"
      className="roles-dialog"
      title={`Roles of ${screen.title}`}
      description="Which roles this screen is captured as, and which one the board shows first and Open signs in as."
      footer={
        <>
          <Button
            variant="ghost"
            className="roles-dialog__reset"
            loading={busy === "reset"}
            disabled={!v.edited || !!busy}
            title={v.edited ? `Use the flow's roles again: ${flowRoles.length ? flowRoles.map((r) => roleName(r, titles)).join(", ") : roleName(v.base, titles)}` : "It follows its flow's roles already"}
            onClick={() => void save({ roles: null, primaryRole: null }, "reset")}
          >
            Follow the flow
          </Button>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy === "save"} disabled={!draft || !rolesChanged(draft, v) || !!busy} onClick={() => draft && void save(rolesInput(draft, v), "save")}>
            Save
          </Button>
        </>
      }
    >
      <div className="form-stack">
        {error ? (
          <ErrorState size="compact" error={error} onRetry={() => load(t.slug)} />
        ) : !accounts || !draft ? (
          <SkeletonText lines={3} />
        ) : (
          <>
            <div className="roles-dialog__list" role="group" aria-label="Captured as">
              {list.map((r) => {
                const on = draft.ticked.includes(r);
                return (
                  <Checkbox
                    key={r}
                    checked={on}
                    disabled={on && draft.ticked.length === 1}
                    onChange={() => setDraft(toggleTick(draft, r, list))}
                    label={roleName(r, titles)}
                    description={roleHint(r, v, accounts, screen.app, titles)}
                  />
                );
              })}
            </div>
            <Select
              label="Shown first and opened as"
              value={draft.primary}
              onChange={(e) => setDraft({ ...draft, primary: e.target.value })}
              options={draft.ticked.map((r) => ({ value: r, label: roleName(r, titles) }))}
            />
            <p className="roles-dialog__note">Other devices run only the primary role. Ticks take effect on the next capture.</p>
          </>
        )}
      </div>
    </Dialog>
  );
}

/** What a role's row says under it: the flow's own role, or why its runs would fail. */
function roleHint(role: string, v: ScreenRoles, accounts: Account[], app: string, titles: readonly { id: string; title: string }[]): string | undefined {
  const account = accounts.find((a) => a.id === role);
  if (role === v.base) return "The flow is written with this role";
  if (!account) return "No sign-in account: add one in Sign-in accounts";
  if (!signsInTo(account, app)) return `Its account doesn't sign in to this app: add ${app} to its apps in Sign-in accounts, or untick it`;
  if (!account.ready) return role === v.primaryNoSignIn ? `Its email and password aren't saved yet: captured as ${roleName(v.base, titles)} until they are` : "Its email and password aren't saved yet";
  return undefined;
}
