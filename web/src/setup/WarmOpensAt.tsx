// Under the "Warm table ready" row: "Opens at: Dashboard as Member, Admin panel as Admin · Change", one line per app
// when there are several. Change opens a dialog that lists the app's flows (lanes) with their screens, each with a
// toggle per role it can be opened as (signed out, the flow's own role, or another role as a variant); a warm-up
// opens a device at each pick, in pick order, as many as there are free tables. Saved daemon-side with PUT
// /warm/screens; without a choice the default is every login by role.
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { warmLabel, type WarmScreens, type WarmStatus } from "../../../src/shared/station";
import type { Account, Flow } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { warmApi } from "../api/warm";
import { action, useAppStore, useBoard } from "../state";
import { Badge, Button, Checkbox, Dialog, ErrorState, IconButton, SkeletonText, toast } from "../ui";
import { draftOf, opensAtText, pickIndex, pickLabel, pickNoSignIn, samePick, togglePick, warmScreenGroups, type ScreenIndex, type WarmDraftPick, type WarmOption } from "./warmScreens";

/** The warm-up's status; reloads when the daemon says the tables changed (every warm-up step and the PUT do) or `key` does. */
export function useWarmStatus(slug: string, key: unknown): { data: WarmStatus | null; set: (s: WarmStatus) => void } {
  const [data, setData] = useState<WarmStatus | null>(null);
  const tables = useAppStore((s) => s.tables);
  useEffect(() => {
    let live = true;
    warmApi.status(slug).then(
      (s) => live && setData(s),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [slug, tables, key]);
  return { data, set: setData };
}

/** The picks a warm-up will skip for want of a sign-in, grouped by the roles missing: [["Member", ["Dashboard as Member"]]]. */
function needsSignIn(ws: WarmScreens): [string, string[]][] {
  const out = new Map<string, string[]>();
  for (const c of ws.chosen) {
    if (!c.needsSignIn?.length) continue;
    const roles = c.needsSignIn.join(" and ");
    out.set(roles, [...(out.get(roles) ?? []), warmLabel(c)]);
  }
  return [...out];
}

export function WarmOpensAt({ slug, refreshKey }: { slug: string; refreshKey: unknown }) {
  const { data, set } = useWarmStatus(slug, refreshKey);
  const [editing, setEditing] = useState<WarmScreens | null>(null);
  if (!data || data.screens.length === 0) return null;
  const several = data.screens.length > 1;
  return (
    <div className="onb__warm">
      {data.screens.map((ws) => (
        <Fragment key={ws.app}>
        <div className="onb__opens">
          <span className="onb__opens-text" title={ws.note ?? undefined}>
            {several ? `${ws.title} opens at: ` : "Opens at: "}
            <span className={ws.chosen.length ? "onb__opens-at" : undefined}>{opensAtText(ws)}</span>
            {ws.chosen.length > 0 && ws.note && <span className="onb__muted"> ({ws.note})</span>}
          </span>
          {ws.chosen.length > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <button type="button" className="onb__opens-change" onClick={() => setEditing(ws)} aria-label={`Change where ${ws.title} opens`}>
                Change
              </button>
            </>
          )}
        </div>
        {/* Before Prepare: the picks a warm-up will skip for want of a sign-in. */}
        {needsSignIn(ws).map(([roles, picks]) => {
          const text = `Needs a sign-in for ${roles}: ${picks.join(", ")}`;
          return (
            <div key={roles} className="onb__opens-warn">
              <span className="onb__opens-text" title={text}>
                {text}
              </span>
            </div>
          );
        })}
        </Fragment>
      ))}
      <WarmScreensDialog slug={slug} target={editing} onClose={() => setEditing(null)} onSaved={set} />
    </div>
  );
}

function WarmScreensDialog({ slug, target: open, onClose, onSaved }: { slug: string; target: WarmScreens | null; onClose: () => void; onSaved: (s: WarmStatus) => void }) {
  // Keep the text while the dialog animates out.
  const last = useRef(open);
  if (open) last.current = open;
  const target = open ?? last.current;
  const [flows, setFlows] = useState<Flow[] | null>(null);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<WarmDraftPick[]>([]);
  const [busy, setBusy] = useState<"save" | "reset" | null>(null);
  const board = useBoard(target ? slug : null);
  const load = () => {
    setError(null);
    Promise.all([api.flows(slug), api.accounts(slug)]).then(
      ([f, a]) => {
        setFlows(f);
        setAccounts(a);
      },
      (err: unknown) => setError(errorMessage(err)),
    );
  };
  useEffect(() => {
    if (!open) return;
    // With the default in use, chosen is the default picks: they start ticked.
    setDraft(draftOf(open));
    setBusy(null);
    load();
  }, [open]);
  const screens: ScreenIndex = useMemo(() => new Map((board.data?.screens ?? []).map((s) => [s.id, { title: s.title, flowId: s.flowId }])), [board.data]);
  const roles = accounts ?? [];
  const groups = useMemo(() => (target && flows ? warmScreenGroups(flows, screens, target.app, accounts ?? []) : []), [target, flows, screens, accounts]);
  if (!target) return null;
  // The daemon says which picks are the default (its rule lives in src/runner/warmscreens.ts only).
  const isDefault = (p: WarmDraftPick) => target.defaults.some((d) => samePick(d, p));
  const known = [...target.chosen, ...target.defaults];

  const save = async (list: WarmDraftPick[], kind: "save" | "reset") => {
    setBusy(kind);
    const res = await action(() => warmApi.setScreens(slug, target.app, list), { error: "Couldn't save the warm screens" });
    setBusy(null);
    if (!res) return;
    onSaved(res);
    toast.success(kind === "reset" ? `${target.title} opens at its default screens` : `Warm screens of ${target.title} saved`, "They take effect on the next warm-up.");
    onClose();
  };
  const same = draft.length === target.chosen.length && draft.every((p, i) => samePick(p, target.chosen[i]));
  const toggle = (screenId: string, o: WarmOption, on: boolean) => setDraft((d) => togglePick(d, { screenId, role: o.role }, on));
  const order = (p: WarmDraftPick) => {
    const at = pickIndex(draft, p);
    return at >= 0 && draft.length > 1 ? <span className="warm-dialog__order">table {at + 1}</span> : null;
  };

  return (
    <Dialog
      open={!!open}
      onClose={onClose}
      dismissible={!busy}
      size="md"
      icon="zap"
      className="warm-dialog"
      title={`Where ${target.title} opens`}
      description="A warm-up opens a device at each pick, in this order, as many as there are free tables. Pick a screen once per role it should open as."
      footer={
        <>
          <Button variant="ghost" className="warm-dialog__reset" loading={busy === "reset"} disabled={!!busy || target.isDefault} onClick={() => void save([], "reset")}>
            Use the default
          </Button>
          <Button variant="secondary" disabled={!!busy} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy === "save"} disabled={!!busy || draft.length === 0 || (same && !target.isDefault)} onClick={() => void save(draft, "save")}>
            Save
          </Button>
        </>
      }
    >
      {error ? (
        <ErrorState size="compact" error={error} onRetry={load} />
      ) : !flows || !accounts ? (
        <SkeletonText lines={4} />
      ) : groups.length === 0 ? (
        <p className="warm-dialog__note">No flow of {target.title} reaches a screen yet.</p>
      ) : (
        <div className="warm-dialog__body">
          <section aria-label="Picked, in order">
            <h3 className="warm-dialog__lane">Picked, in order</h3>
            {draft.length === 0 ? (
              <p className="warm-dialog__note">Nothing picked. Pick at least one screen, or use the default.</p>
            ) : (
              <ol className="warm-dialog__picked">
                {draft.map((p, i) => {
                  const label = pickLabel(p, screens, roles, known);
                  return (
                    <li key={`${p.screenId}:${p.role ?? ""}`} className="warm-dialog__pick">
                      <span className="warm-dialog__order">table {i + 1}</span>
                      <span className="warm-dialog__pick-name">{label}</span>
                      {pickNoSignIn(groups, p) && <span className="warm-dialog__hint">no sign-in saved</span>}
                      {isDefault(p) && <Badge size="sm">Default</Badge>}
                      <IconButton icon="x" size="sm" label={`Remove ${label}`} onClick={() => setDraft((d) => togglePick(d, p, false))} />
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
          <div className="warm-dialog__groups">
            {groups.map((g) => (
              <fieldset key={g.flowId} className="warm-dialog__group">
                <legend className="warm-dialog__lane">{g.flowName}</legend>
                {g.screens.map((s) => {
                  if (s.options.length === 1 && s.options[0].role === null) {
                    const o = s.options[0];
                    const p = { screenId: s.id, role: o.role };
                    return (
                      <Checkbox
                        key={s.id}
                        checked={pickIndex(draft, p) >= 0}
                        onChange={(on) => toggle(s.id, o, on)}
                        label={
                          <span className="warm-dialog__screen">
                            {s.title}
                            {isDefault(p) && <Badge size="sm">Default</Badge>}
                            {order(p)}
                          </span>
                        }
                        description={o.label}
                      />
                    );
                  }
                  return (
                    <div key={s.id} className="warm-dialog__row">
                      <span className="warm-dialog__row-title" id={`warm-${g.flowId}-${s.id}`}>
                        {s.title}
                      </span>
                      <div className="warm-dialog__chips" role="group" aria-labelledby={`warm-${g.flowId}-${s.id}`}>
                        {s.options.map((o) => {
                          const p = { screenId: s.id, role: o.role };
                          const on = pickIndex(draft, p) >= 0;
                          return (
                            <Button
                              key={o.role ?? ""}
                              size="sm"
                              variant="secondary"
                              pressed={on}
                              icon={on ? "check" : undefined}
                              className="warm-dialog__chip"
                              title={o.role === null ? o.label : o.own ? `As a flow that signs in as ${o.label}` : `Opened as ${o.label} over a flow's own role`}
                              onClick={() => toggle(s.id, o, !on)}
                            >
                              {o.label}
                              {isDefault(p) && (
                                <>
                                  <span className="sr-only">, </span>
                                  <Badge size="sm">Default</Badge>
                                </>
                              )}
                              {o.noSignIn && (
                                <span className="warm-dialog__hint">
                                  <span className="sr-only">, </span>no sign-in saved
                                </span>
                              )}
                              {order(p) && (
                                <>
                                  <span className="sr-only">, </span>
                                  {order(p)}
                                </>
                              )}
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </fieldset>
            ))}
          </div>
        </div>
      )}
    </Dialog>
  );
}
