// Small pieces shared by the non-board pages: project chips, counters, the T3 pairing card,
// shot lookups (shot id → image) and a few data hooks that are not in the store.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Id, Platform, ProjectSummary, ShotRef } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { deviceLabel, screenOn } from "../board/devices";
import { Link } from "../router";
import { action, loadBoard, loadComments, loadTasks, useAppStore, useProjects, useT3 } from "../state";
import { Button, CodeBlock, Icon, Monogram, TextField, cx, type IconName } from "../ui";

// ---------------------------------------------------------------- projects

/** projectId → project summary. */
export function useProjectMap(): Record<Id, ProjectSummary> {
  const { data } = useProjects();
  return useMemo(() => Object.fromEntries((data ?? []).map((p) => [p.id, p])), [data]);
}

export function ProjectChip({ project, size = 16, className }: { project: Pick<ProjectSummary, "name" | "color" | "slug"> | null | undefined; size?: number; className?: string }) {
  if (!project) return null;
  return (
    <span className={cx("pchip", className)}>
      <Monogram name={project.name} color={project.color} size={size} />
      <span className="pchip__name">{project.name}</span>
    </span>
  );
}

export const PLATFORM_ICON: Record<Platform, IconName> = { ios: "phone", android: "phone", web: "monitor" };
export const PLATFORM_LABEL: Record<Platform, string> = { ios: "iOS", android: "Android", web: "Web" };

/** Load the tasks and comments of every project into the store (for cross-project views). */
export function useAllProjectData(opts: { tasks?: boolean; comments?: boolean; boards?: boolean } = {}): void {
  const { data } = useProjects();
  const slugs = (data ?? []).map((p) => p.slug).join(",");
  useEffect(() => {
    if (!slugs) return;
    for (const slug of slugs.split(",")) {
      if (opts.tasks) void loadTasks(slug);
      if (opts.comments) void loadComments(slug);
      if (opts.boards) void loadBoard(slug);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slugs]);
}

// ---------------------------------------------------------------- shots

export interface ShotInfo extends ShotRef {
  projectSlug: string;
  title: string;
  taskId?: Id;
  iteration?: number;
}

/** Every shot id the loaded boards know (current shots and try candidates, on every device) → its image. */
export function useShotLookup(): Record<Id, ShotInfo> {
  const boards = useAppStore((s) => s.boards);
  return useMemo(() => {
    const out: Record<Id, ShotInfo> = {};
    for (const [key, b] of Object.entries(boards)) {
      if (key.includes("@")) continue;
      for (const s of b.screens) {
        for (const device of ["", ...Object.keys(s.devices ?? {})]) {
          const on = screenOn(s, device);
          if (!on) continue;
          // Another device's shot says which: "Home · Mobile".
          const title = device ? `${s.title} · ${deviceLabel(device)}` : s.title;
          const cur = on.current;
          if (cur) out[cur.id] = { id: cur.id, screenId: cur.screenId, version: cur.version, url: cur.url, width: cur.width, height: cur.height, mapHash: cur.mapHash, device: cur.device, capture: cur.capture, projectSlug: b.project.slug, title, taskId: cur.taskId ?? undefined, iteration: cur.iteration ?? undefined };
          for (const c of on.candidates) out[c.id] = { ...c, projectSlug: b.project.slug, title };
        }
      }
    }
    return out;
  }, [boards]);
}

// ---------------------------------------------------------------- flows (not in the store)

// ---------------------------------------------------------------- counters

export function Stat({ n, label, tone = "neutral", icon, to, title }: { n: number; label: string; tone?: "neutral" | "try" | "agent" | "error" | "needs" | "pending" | "unexpected" | "done"; icon?: IconName; to?: string; title?: string }) {
  const body = (
    <>
      <span className="stat__n">
        {icon && <Icon name={icon} size={13} stroke={2.1} />}
        {n}
      </span>
      <span className="stat__label">{label}</span>
    </>
  );
  const cls = cx("stat", `stat--${tone}`, n === 0 && "stat--zero");
  return to ? (
    <Link to={to} className={cls} title={title} aria-label={`${n} ${label}`}>
      {body}
    </Link>
  ) : (
    <span className={cls} title={title}>
      {body}
    </span>
  );
}

// ---------------------------------------------------------------- T3 pairing

export const PAIR_COMMAND = "t3 pair --scope orchestration:read --scope orchestration:operate --scope source-control:write --label vibeboard";

/** Pair vibeboard with T3: run the command, paste the token. */
export function T3PairForm({ onDone, compact }: { onDone?: () => void; compact?: boolean }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!token.trim()) {
      setError("Paste the token that t3 pair printed.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.t3Connect({ pairingToken: token.trim() });
      setToken("");
      onDone?.();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className={cx("t3pair", compact && "t3pair--compact")}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <ol className="t3pair__steps">
        <li>
          <span className="t3pair__n" aria-hidden="true">1</span>
          <div className="t3pair__step">
            <span className="t3pair__label">On this machine, run</span>
            <CodeBlock code={PAIR_COMMAND} language="sh" wrap />
          </div>
        </li>
        <li>
          <span className="t3pair__n" aria-hidden="true">2</span>
          <div className="t3pair__step">
            <TextField
              label="Paste the pairing token"
              placeholder="t3p_…"
              mono
              value={token}
              onChange={(e) => setToken(e.target.value)}
              error={error}
              hint="Kept in ~/.vibeboard/credentials.json (0600). vibeboard only asks for the scopes above."
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        </li>
      </ol>
      <div className="t3pair__actions">
        <Button type="submit" variant="primary" icon="plug" loading={busy}>
          Connect T3
        </Button>
      </div>
    </form>
  );
}

/** The "connect T3" card on Home (only when T3 is not connected). */
export function T3ConnectCard() {
  const t3 = useT3();
  if (!t3.data || t3.data.connected) return null;
  return (
    <details className="t3connect" aria-labelledby="t3connect-title">
      <summary className="t3connect__intro">
        <span className="t3connect__icon" aria-hidden="true">
          <Icon name="plug" size={20} />
        </span>
        <div>
          <h2 className="t3connect__title" id="t3connect-title">
            {t3.data.paired ? "T3 Code is offline" : "Connect T3 Code"}
          </h2>
          <p className="t3connect__desc">
            {!t3.data.paired && t3.data.environmentLabel ? (
              <>
                T3{t3.data.serverVersion ? ` ${t3.data.serverVersion}` : ""} is running on <strong>{t3.data.environmentLabel}</strong>. Pair vibeboard with it so a comment can become a T3 thread; until then, threads wait in the outbox.
              </>
            ) : t3.data.paired ? (
              <>
                vibeboard is paired but can't reach T3 at <span className="mono">{t3.data.baseUrl}</span>. Threads wait in the outbox and go out as soon as it is back.
                {t3.data.error && <span className="t3connect__err"> {t3.data.error}</span>}
              </>
            ) : (
              <>
                Every change in vibeboard runs as a T3 thread. T3 Code was not found at <span className="mono">{t3.data.baseUrl}</span>: start it, then pair.
              </>
            )}
          </p>
        </div>
        <span className="t3connect__open" aria-hidden="true">
          {t3.data.paired ? "Pair again" : "Connect"}
          <Icon name="chevron-down" size={14} />
        </span>
      </summary>
      <div className="t3connect__form">
        <T3PairForm compact />
      </div>
    </details>
  );
}

// ---------------------------------------------------------------- misc

/** "3 m ago"-style day grouping label. */
export function dayLabel(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(new Date(now)) - start(d)) / 86400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff < 7) return d.toLocaleDateString(undefined, { weekday: "long" });
  return d.toLocaleDateString(undefined, { month: "long", day: "numeric", year: d.getFullYear() === new Date(now).getFullYear() ? undefined : "numeric" });
}

/** A labelled key/value list. */
export function Meta({ items, className }: { items: [ReactNode, ReactNode][]; className?: string }) {
  return (
    <dl className={cx("meta", className)}>
      {items
        .filter(([, v]) => v !== null && v !== undefined && v !== false && v !== "")
        .map(([k, v], i) => (
          <div className="meta__row" key={i}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
    </dl>
  );
}

/** Run a mutation with a toast; returns whether it succeeded. */
export async function run<T>(fn: () => Promise<T>, success?: string): Promise<boolean> {
  return (await action(fn, { success })) !== null;
}

/** Tail of a path: "…/code/app". */
export function shortPath(path: string | null | undefined, keep = 2): string {
  if (!path) return "";
  const home = path.replace(/^\/Users\/[^/]+/, "~");
  const parts = home.split("/");
  return parts.length > keep + 1 ? `…/${parts.slice(-keep).join("/")}` : home;
}
