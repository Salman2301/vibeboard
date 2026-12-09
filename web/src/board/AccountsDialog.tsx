// Sign-in accounts: the roles a project's flows sign in as, with the email and password vibeboard
// passes to every flow (<ROLE>_EMAIL, <ROLE>_PASSWORD). Owner only; the password is write-only
// here: the daemon only says whether one is saved. The board opens the dialog; the setup page's
// Sign-ins section reuses AccountRow (with a `slug`, outside the board).
import { useCallback, useContext, useEffect, useState } from "react";
import type { Account } from "../../../src/shared/types";
import { api } from "../api";
import { action } from "../state";
import { Badge, Button, Callout, Dialog, ErrorState, SkeletonText, TextArea, TextField, toast } from "../ui";
import { BoardContext } from "./context";

export const ROLE_ID = /^[a-z][a-z0-9-]{0,39}$/;
export const roleIdFrom = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+$/, "")
    .slice(0, 40);

/** The env var names a role's flows read (as the daemon's accountEnvNames): MEMBER_EMAIL for "member". */
export function accountEnv(id: string): Account["env"] {
  const base = id.toUpperCase().replace(/-/g, "_");
  return { email: `${base}_EMAIL`, password: `${base}_PASSWORD` };
}

export function AccountsDialog({ open, onClose, slug: slugProp }: { open: boolean; onClose: () => void; /** Outside the board; on the board it comes from the board. */ slug?: string }) {
  const ctx = useContext(BoardContext);
  const slug = slugProp ?? ctx?.slug ?? "";
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    setError(null);
    api.accounts(slug).then(setAccounts, (err: Error) => setError(err.message));
  }, [slug]);
  useEffect(() => {
    if (open) load();
  }, [open, load]);
  const replace = (a: Account) => setAccounts((list) => (list?.some((x) => x.id === a.id) ? list.map((x) => (x.id === a.id ? a : x)) : [...(list ?? []), a]));
  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="lg"
      title="Sign-in accounts"
      icon="users"
      description="The roles your flows sign in as. Each flow gets the role's email and password as env vars, so one flow per role can reach that role's screens without signing up new accounts. Kept on this Mac in vibeboard's data folder, never in the repo; passwords are hidden from run logs."
      footer={
        <Button variant="ghost" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="accounts">
        {error ? (
          <ErrorState size="compact" error={error} onRetry={load} />
        ) : !accounts ? (
          <SkeletonText lines={4} />
        ) : (
          <>
            {accounts.length === 0 && (
              <Callout tone="info" title="No roles yet">
                Add one per kind of user (member, owner, admin…). Flows use <code>MEMBER_EMAIL</code> and <code>MEMBER_PASSWORD</code> for a role "member".
              </Callout>
            )}
            {accounts.map((a) => (
              <AccountRow key={a.id} slug={slug} account={a} onSaved={replace} onRemoved={load} />
            ))}
            <NewRole slug={slug} existing={accounts.map((a) => a.id)} onAdded={replace} />
          </>
        )}
      </div>
    </Dialog>
  );
}

export interface AccountRowProps {
  slug: string;
  account: Account;
  onSaved: (a: Account) => void;
  /** Offer Remove / Clear (the dialog); left out, the row only saves (setup). */
  onRemoved?: () => void;
  /** A role that has no account yet (setup): saved with these on the first save. */
  create?: { title: string; description: string; apps: string[] };
  /** Where test accounts come from (the setup proposal's hint). */
  hint?: string | null;
}

export function AccountRow({ slug, account, onSaved, onRemoved, create, hint }: AccountRowProps) {
  // On the board the role's flows are listed, with a capture once it is ready.
  const ctx = useContext(BoardContext);
  const [email, setEmail] = useState(account.email ?? "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setEmail(account.email ?? ""), [account.email]);
  // The daemon says which flows sign in as the role; the board knows their names.
  const flows = ctx ? (account.flowIds ?? []).map((id) => ctx.flows.get(id)).filter((f): f is NonNullable<typeof f> => !!f && !f.removedAt) : [];
  const dirty = email.trim() !== (account.email ?? "") || password !== "";
  const save = async () => {
    setBusy(true);
    const saved = await action(() => api.saveAccount(slug, account.id, { ...create, email: email.trim(), ...(password ? { password } : {}) }));
    setBusy(false);
    if (!saved) return;
    setPassword("");
    onSaved(saved);
    toast.success(`${saved.title}: ${saved.ready ? "ready to sign in" : "saved"}`);
  };
  const remove = async () => {
    setBusy(true);
    const ok = await action(() => api.removeAccount(slug, account.id));
    setBusy(false);
    if (ok) onRemoved?.();
  };
  return (
    <section className="accounts__role" aria-label={account.title}>
      <header className="accounts__head">
        <span className="accounts__title">{account.title}</span>
        <code className="accounts__id">{account.id}</code>
        {account.ready ? (
          <Badge tone="done" size="sm" icon="check">
            Ready
          </Badge>
        ) : (
          <Badge tone="needs" size="sm">
            Needs sign-in
          </Badge>
        )}
        {account.source === "config" && (
          <Badge tone="neutral" variant="outline" size="sm" title="Described in vibeboard.config.json">
            config
          </Badge>
        )}
      </header>
      {account.description && <p className="accounts__desc">{account.description}</p>}
      {hint && <p className="accounts__desc">Test accounts: {hint}</p>}
      <form
        className="accounts__fields"
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty) void save();
        }}
      >
        <TextField label="Email or username" size="sm" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" spellCheck={false} />
        <TextField
          label="Password"
          size="sm"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="new-password"
          placeholder={account.hasPassword ? "Saved (type to replace)" : "Not saved"}
        />
        <div className="accounts__actions">
          <Button type="submit" size="sm" variant="primary" loading={busy} disabled={!dirty}>
            Save
          </Button>
          {onRemoved && (account.source === "local" || account.email || account.hasPassword) && (
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void remove()}>
              {account.source === "local" ? "Remove role" : "Clear"}
            </Button>
          )}
        </div>
      </form>
      <p className="accounts__env">
        Flows read <code>{account.env.email}</code> and <code>{account.env.password}</code>
        {account.apps.length ? ` · ${account.apps.join(", ")}` : ""}
      </p>
      {flows.length > 0 && (
        <div className="accounts__waiting">
          <span>
            {account.ready ? "Signs in on" : "Waiting for it:"} {flows.map((f) => f.name).join(", ")}
          </span>
          {account.ready && ctx && (
            <Button type="button" size="sm" variant="secondary" icon="refresh" onClick={() => ctx.recapture({ flowIds: flows.map((f) => f.id) })}>
              Capture {flows.length === 1 ? "this flow" : `these ${flows.length} flows`}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

function NewRole({ slug, existing, onAdded }: { slug: string; existing: string[]; onAdded: (a: Account) => void }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const id = roleIdFrom(title);
  const problem = !title.trim() ? null : !ROLE_ID.test(id) ? "Start the name with a letter." : existing.includes(id) ? `A role "${id}" exists already.` : null;
  const add = async () => {
    if (!title.trim() || problem) return;
    setBusy(true);
    const saved = await action(() => api.saveAccount(slug, id, { title: title.trim(), description: description.trim() }));
    setBusy(false);
    if (!saved) return;
    setTitle("");
    setDescription("");
    onAdded(saved);
  };
  return (
    <form
      className="accounts__new"
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
    >
      <span className="accounts__title">Add a role</span>
      <TextField label="Name" size="sm" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Gym owner" error={problem} hint={title.trim() && !problem ? `Role id ${id}` : undefined} />
      <TextArea label="Who it is (for the agents writing flows)" value={description} onChange={(e) => setDescription(e.target.value)} minRows={2} placeholder="Owns a gym with an active licence; sees the dashboard, members and billing" />
      <div className="accounts__actions">
        <Button type="submit" size="sm" variant="secondary" icon="plus" loading={busy} disabled={!title.trim() || !!problem}>
          Add role
        </Button>
      </div>
    </form>
  );
}
