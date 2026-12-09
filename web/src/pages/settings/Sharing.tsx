// Settings → Sharing: tunnel, guest links (created once, revocable), owner passcode, auto-send.
import { useEffect, useState } from "react";
import type { GuestLink, TunnelProvider } from "../../../../src/shared/types";
import { api, errorMessage } from "../../api";
import { action, useProjects, useSettings, useShare } from "../../state";
import { Badge, Button, Callout, Checkbox, ConfirmDialog, CopyButton, Dialog, EmptyState, ErrorState, Icon, RelativeTime, Segmented, Select, Skeleton, Switch, TextField, cx, plural } from "../../ui";
import { useProjectMap } from "../common";
import { SetCard, SetRow, saveSettings } from "./shared";

const TUNNEL: Record<TunnelProvider, { label: string; note: string }> = {
  zrok: { label: "zrok (reserved share)", note: "A stable URL that survives restarts." },
  cloudflared: { label: "Cloudflare quick tunnel", note: "A new trycloudflare.com URL each time." },
  tailscale: { label: "Tailscale Serve / Funnel", note: "Your tailnet, or public with Funnel." },
  none: { label: "No tunnel", note: "Only this machine can open vibeboard." },
};

export function SharingSection() {
  const settings = useSettings().data;
  return (
    <div className="set-stack">
      <TunnelCard />
      <GuestsCard />
      <SetCard title="Owner access" description="The owner is whoever uses vibeboard from this machine, or unlocks owner mode remotely with the passcode.">
        <PasscodeForm />
        {settings && (
          <SetRow label="Send approved comments to T3 automatically" description="When you approve a guest's comment, vibeboard sends it on as a task. Off: approved comments wait for you to press Send.">
            <Switch hideLabel label="Send approved comments automatically" checked={settings.share.autoSendApproved} onChange={(v) => void saveSettings({ share: { autoSendApproved: v } })} />
          </SetRow>
        )}
      </SetCard>
    </div>
  );
}

function TunnelCard() {
  const share = useShare();
  const settings = useSettings().data;
  const [busy, setBusy] = useState(false);
  const s = share.data;
  const provider = settings?.share.tunnel ?? s?.tunnel ?? "none";
  const running = s?.state === "up" || s?.state === "starting";
  return (
    <SetCard
      title="Tunnel"
      description="Guests reach vibeboard through a tunnel. The T3 port itself is never tunnelled."
      actions={
        s && (
          <Badge tone={s.state === "up" ? "done" : s.state === "starting" ? "agent" : s.state === "failed" ? "error" : "neutral"} live={s.state === "starting"} dot={s.state === "up" ? "live" : undefined}>
            {s.state === "up" ? "Sharing" : s.state === "starting" ? "Starting" : s.state === "failed" ? "Failed" : "Off"}
          </Badge>
        )
      }
    >
      {share.status === "error" && !s ? (
        <ErrorState title="Couldn't read the share status" error={share.error} onRetry={share.reload} size="compact" />
      ) : !s || !settings ? (
        <Skeleton height={80} radius={10} />
      ) : (
        <>
          <SetRow label="Provider" description={TUNNEL[provider].note} htmlFor="tunnel-provider">
            <Select
              id="tunnel-provider"
              size="sm"
              label="Tunnel provider"
              hideLabel
              value={provider}
              disabled={running}
              onChange={(e) => void saveSettings({ share: { tunnel: e.target.value as TunnelProvider } })}
              options={(["zrok", "cloudflared", "tailscale", "none"] as TunnelProvider[]).map((p) => ({ value: p, label: `${TUNNEL[p].label}${p !== "none" && !s.available.includes(p) ? " (not installed)" : ""}`, disabled: p !== "none" && !s.available.includes(p) }))}
            />
          </SetRow>
          <div className="tunnel">
            {s.state === "up" && s.publicUrl ? (
              <div className="tunnel__url">
                <Icon name="globe" size={15} />
                <a href={s.publicUrl} target="_blank" rel="noreferrer noopener" className="mono">
                  {s.publicUrl}
                </a>
                <CopyButton text={s.publicUrl} label="Copy public URL" />
              </div>
            ) : (
              <span className="muted tunnel__off">{s.state === "starting" ? "Opening the tunnel…" : s.state === "failed" ? (s.error ?? "The tunnel failed to start.") : "Not shared."}</span>
            )}
            <Button
              variant={running ? "secondary" : "primary"}
              icon={running ? "stop" : "share"}
              loading={busy}
              disabled={!running && provider === "none"}
              onClick={async () => {
                setBusy(true);
                await action(() => (running ? api.stopShare() : api.startShare()));
                setBusy(false);
              }}
            >
              {running ? "Stop sharing" : "Start sharing"}
            </Button>
          </div>
        </>
      )}
    </SetCard>
  );
}

function GuestsCard() {
  const pmap = useProjectMap();
  const [list, setList] = useState<{ data: GuestLink[] | null; error: string | null }>({ data: null, error: null });
  const [reload, setReload] = useState(0);
  const [creating, setCreating] = useState(false);
  const [revoke, setRevoke] = useState<GuestLink | null>(null);
  const [revoking, setRevoking] = useState(false);
  useEffect(() => {
    let live = true;
    api
      .guests()
      .then((data) => live && setList({ data, error: null }))
      .catch((err) => live && setList((l) => ({ data: l.data, error: errorMessage(err) })));
    return () => {
      live = false;
    };
  }, [reload]);
  const now = Date.now();
  const status = (g: GuestLink) => (g.revokedAt ? "revoked" : g.expiresAt && new Date(g.expiresAt).getTime() < now ? "expired" : "active");
  const guests = list.data ?? [];
  return (
    <SetCard
      title="Guest links"
      description="Named, scoped to projects, expiring and revocable. Guest comments and replies wait for your approval before anything reaches T3."
      actions={
        <Button size="sm" variant="primary" icon="plus" onClick={() => setCreating(true)}>
          New guest link
        </Button>
      }
    >
      {list.error && !list.data ? (
        <ErrorState title="Couldn't load guest links" error={list.error} onRetry={() => setReload((n) => n + 1)} size="compact" />
      ) : !list.data ? (
        <Skeleton height={120} radius={10} />
      ) : guests.length === 0 ? (
        <EmptyState icon="users" title="No guest links" size="compact">
          Create one to let a teammate comment on a project.
        </EmptyState>
      ) : (
        <div className="dtable-wrap dtable-wrap--flat">
          <table className="dtable guests">
            <thead>
              <tr>
                <th>Name</th>
                <th>Projects</th>
                <th>Role</th>
                <th>Expires</th>
                <th>Last seen</th>
                <th className="dtable__actions">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {guests.map((g) => {
                const st = status(g);
                return (
                  <tr key={g.id} className={cx(st !== "active" && "is-muted")}>
                    <td>
                      <div className="dtable__main">{g.name}</div>
                      <div className="dtable__sub mono">/g/{g.tokenPreview}…</div>
                    </td>
                    <td>
                      <span className="guests__projects">
                        {g.projectIds.map((id) => (
                          <Badge key={id} tone="neutral">
                            {pmap[id]?.name ?? id}
                          </Badge>
                        ))}
                      </span>
                    </td>
                    <td>
                      <Badge tone={g.role === "comment" ? "agent" : "neutral"} icon={g.role === "comment" ? "comment" : "eye"}>
                        {g.role === "comment" ? "Can comment" : "View only"}
                      </Badge>
                    </td>
                    <td className="nowrap">
                      {st === "revoked" ? <Badge tone="error">Revoked</Badge> : st === "expired" ? <Badge tone="stale">Expired</Badge> : g.expiresAt ? <RelativeTime date={g.expiresAt} /> : <span className="muted">Never</span>}
                    </td>
                    <td className="nowrap muted">{g.lastSeenAt ? <RelativeTime date={g.lastSeenAt} /> : "Never"}</td>
                    <td className="dtable__actions">
                      {st === "active" && (
                        <Button size="sm" variant="ghost" icon="x" onClick={() => setRevoke(g)} className="guests__revoke">
                          Revoke
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <CreateGuestDialog
        open={creating}
        onClose={() => {
          setCreating(false);
          setReload((n) => n + 1);
        }}
      />
      <ConfirmDialog
        open={!!revoke}
        onClose={() => setRevoke(null)}
        danger
        busy={revoking}
        confirmLabel="Revoke"
        title={`Revoke ${revoke?.name}'s link?`}
        onConfirm={async () => {
          if (!revoke) return;
          setRevoking(true);
          await action(() => api.revokeGuest(revoke.id), { success: `${revoke.name}'s link revoked` });
          setRevoking(false);
          setRevoke(null);
          setReload((n) => n + 1);
        }}
      >
        The link stops working at once and {revoke?.name}'s open sessions end. Their comments stay.
      </ConfirmDialog>
    </SetCard>
  );
}

function CreateGuestDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { data: projects } = useProjects();
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [role, setRole] = useState<"comment" | "view">("comment");
  const [expiry, setExpiry] = useState("7");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<GuestLink | null>(null);
  useEffect(() => {
    if (!open) return;
    setName("");
    setPicked(projects?.[0] ? [projects[0].id] : []);
    setRole("comment");
    setExpiry("7");
    setError(null);
    setCreated(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const valid = name.trim().length > 0 && picked.length > 0;
  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      setCreated(await api.createGuest({ name: name.trim(), projectIds: picked, role, expiresInDays: expiry === "never" ? null : Number(expiry) }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={created ? `Link for ${created.name}` : "New guest link"}
      icon={created ? "link" : "users"}
      footer={
        created ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" icon="link" loading={busy} disabled={!valid} onClick={() => void submit()}>
              Create link
            </Button>
          </>
        )
      }
    >
      {created ? (
        <div className="form-stack">
          <Callout tone="warning" title="Copy it now">
            This is the only time the full link is shown. vibeboard keeps only a hash of the token.
          </Callout>
          <div className="guest-link">
            <span className="mono guest-link__url">{created.url}</span>
            <CopyButton text={created.url ?? ""} label="Copy link" showLabel size="md" />
          </div>
          <p className="muted">
            {created.name} can {created.role === "comment" ? "comment on" : "view"} {plural(created.projectIds.length, "project")}
            {created.expiresAt ? <> until <RelativeTime date={created.expiresAt} /></> : ", with no expiry"}. The name is bound to the link.
          </p>
        </div>
      ) : (
        <form
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <TextField label="Name" placeholder="Their name" value={name} onChange={(e) => setName(e.target.value)} hint="Shown on everything they write. They can't change it." autoFocus data-autofocus />
          <fieldset className="checks">
            <legend className="field__label">Projects</legend>
            {(projects ?? []).map((p) => (
              <Checkbox key={p.id} checked={picked.includes(p.id)} onChange={(v) => setPicked((s) => (v ? [...s, p.id] : s.filter((x) => x !== p.id)))} label={p.name} />
            ))}
          </fieldset>
          <div className="field">
            <span className="field__label">Role</span>
            <Segmented<"comment" | "view">
              label="Role"
              value={role}
              onChange={setRole}
              items={[
                { id: "comment", label: "Can comment", icon: "comment" },
                { id: "view", label: "View only", icon: "eye" },
              ]}
            />
          </div>
          <Select
            label="Expires"
            value={expiry}
            onChange={(e) => setExpiry(e.target.value)}
            options={[
              { value: "1", label: "In 1 day" },
              { value: "7", label: "In 7 days" },
              { value: "30", label: "In 30 days" },
              { value: "never", label: "Never" },
            ]}
          />
          {error && <Callout tone="error">{error}</Callout>}
        </form>
      )}
    </Dialog>
  );
}

function PasscodeForm() {
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [busy, setBusy] = useState(false);
  const mismatch = b.length > 0 && a !== b;
  const short = a.length > 0 && a.length < 4;
  return (
    <form
      className="passcode"
      onSubmit={async (e) => {
        e.preventDefault();
        if (a.length < 4 || a !== b) return;
        setBusy(true);
        const ok = await action(() => api.setPasscode(a), { success: "Owner passcode saved" });
        setBusy(false);
        if (ok) {
          setA("");
          setB("");
        }
      }}
    >
      <div className="set-row__text">
        <span className="set-row__label">Owner passcode</span>
        <span className="set-row__desc">Unlocks owner mode from another device. Stored hashed; repeated wrong tries lock out by connection.</span>
      </div>
      <div className="passcode__fields">
        <TextField label="New passcode" type="password" autoComplete="new-password" size="sm" value={a} onChange={(e) => setA(e.target.value)} error={short ? "At least 4 characters" : null} />
        <TextField label="Repeat" type="password" autoComplete="new-password" size="sm" value={b} onChange={(e) => setB(e.target.value)} error={mismatch ? "Doesn't match" : null} />
        <Button type="submit" size="sm" icon="lock" loading={busy} disabled={a.length < 4 || a !== b}>
          Set passcode
        </Button>
      </div>
    </form>
  );
}
