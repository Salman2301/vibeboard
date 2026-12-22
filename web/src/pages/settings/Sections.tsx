// Settings sections other than Prompts and Sharing.
import { useEffect, useMemo, useState } from "react";
import type { Platform, PromptTemplate, RuntimeMode, Task } from "../../../../src/shared/types";
import { warmLabel } from "../../../../src/shared/station";
import { api, errorMessage } from "../../api";
import { Link, paths } from "../../router";
import { openShortcuts } from "../../shell/shellStore";
import { action, setTheme, useActiveRuns, useAppStore, useCatalog, useProjects, useSettings, useT3, useTables, useTheme } from "../../state";
import {
  Badge,
  Button,
  Callout,
  CopyButton,
  Dialog,
  ErrorState,
  Icon,
  IconButton,
  LogoMark,
  ModelBadge,
  ModelPicker,
  ProgressBar,
  RelativeTime,
  Segmented,
  Select,
  Skeleton,
  Switch,
  TaskStateChip,
  cx,
  plural,
  type IconName,
} from "../../ui";
import { RUNTIME_MODES } from "../../task/ThreadPanel";
import { PLATFORM_LABEL, T3PairForm, useAllProjectData, useProjectMap } from "../common";
import { NumberSetting, SetCard, SetRow, saveSettings } from "./shared";

// ---------------------------------------------------------------- shared data

type McpInfo = Awaited<ReturnType<typeof api.mcpInfo>>;

function useMcpInfo(): { data: McpInfo | null; error: string | null; reload: () => void } {
  const [s, setS] = useState<{ data: McpInfo | null; error: string | null }>({ data: null, error: null });
  const [k, setK] = useState(0);
  useEffect(() => {
    let live = true;
    api
      .mcpInfo()
      .then((data) => live && setS({ data, error: null }))
      .catch((err) => live && setS((x) => ({ data: x.data, error: errorMessage(err) })));
    return () => {
      live = false;
    };
  }, [k]);
  return { ...s, reload: () => setK((n) => n + 1) };
}

const MCP_CLIENT: Record<string, { label: string; icon: IconName }> = {
  "claude-code": { label: "Claude Code", icon: "terminal" },
  codex: { label: "Codex", icon: "code" },
  "claude-desktop": { label: "Claude Desktop", icon: "monitor" },
};

const ACTIVE_TASK: Task["state"][] = ["waiting-t3", "sending", "preparing", "working", "needs-you", "capturing", "review", "applying", "push-failed", "pr-open", "no-changes"];

// ---------------------------------------------------------------- overview

export function OverviewSection() {
  const tables = useTables();
  const runs = useActiveRuns();
  const pmap = useProjectMap();
  const tasks = useAppStore((s) => s.tasks);
  useAllProjectData({ tasks: true });
  const mcp = useMcpInfo();
  const view = tables.data;

  const open = useMemo(() => (Object.values(tasks) as Task[]).filter((t) => ACTIVE_TASK.includes(t.state) && pmap[t.projectId]).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)), [tasks, pmap]);
  const byState = useMemo(() => {
    const m: Partial<Record<Task["state"], number>> = {};
    for (const t of open) m[t.state] = (m[t.state] ?? 0) + 1;
    return m;
  }, [open]);

  const tbl = view?.tables ?? [];
  const down = tbl.filter((t) => t.health !== "ok");
  // A table a warm-up holds at a warm screen is free: any run takes it at once.
  const busy = tbl.filter((t) => t.lease && !t.warm && t.health === "ok");
  const free = tbl.length - down.length - busy.length;
  const servers = view?.devServers ?? [];
  const up = servers.filter((s) => s.state === "up");

  return (
    <div className="set-grid">
      <SetCard title="Tables" actions={<Link to={paths.tables()} className="set-link">Open Tables <Icon name="arrow-right" size={13} /></Link>}>
        {!view ? (
          <Skeleton height={120} radius={10} />
        ) : (
          <>
            <div className="ov-counts">
              <span className="ov-count ov-count--done"><strong>{free}</strong> free</span>
              <span className="ov-count ov-count--agent"><strong>{busy.length}</strong> busy</span>
              <span className={cx("ov-count", down.length > 0 && "ov-count--error")}><strong>{down.length}</strong> down</span>
            </div>
            <ul className="ov-list">
              {tbl.map((t) => (
                <li key={t.id} className="ov-list__row">
                  <span className={cx("ov-dot", t.health !== "ok" ? "is-error" : t.lease && !t.warm ? "is-busy" : "is-free")} aria-hidden="true" />
                  <span className="mono ov-list__name">{t.name}</span>
                  <span className="ov-list__meta">{t.health !== "ok" ? (t.healthReason ?? "Unhealthy") : t.warm ? `warm · ${warmLabel({ title: t.warm.screenTitle, roleTitle: t.warm.roleTitle })}` : t.lease ? t.lease.holder.label : "Free"}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </SetCard>

      <SetCard title="Running e2e flows" actions={<Link to={paths.runs()} className="set-link">Open Runs <Icon name="arrow-right" size={13} /></Link>}>
        {runs.length === 0 ? (
          <p className="muted ov-empty">Nothing running right now.</p>
        ) : (
          <ul className="ov-runs">
            {runs.map((r) => (
              <li key={r.id}>
                <div className="ov-runs__top">
                  <span className="ov-runs__name">{(r.progress.flowId ?? r.flowIds[0] ?? "").split("/").pop()}</span>
                  <span className="muted">{r.status === "queued" ? "queued" : r.progress.stepCount ? `step ${r.progress.stepIndex}/${r.progress.stepCount}` : r.status}</span>
                </div>
                <ProgressBar value={r.status === "queued" ? 0 : r.progress.stepCount ? r.progress.stepIndex / r.progress.stepCount : null} size="sm" tone={r.priority === "task" ? "try" : "agent"} label={`Run ${r.id}`} />
                <div className="ov-runs__meta">
                  {pmap[r.projectId]?.name} · {r.app} · {r.trigger}
                </div>
              </li>
            ))}
          </ul>
        )}
      </SetCard>

      <T3Card />

      <SetCard title="MCP" actions={<Link to={paths.settings("mcp")} className="set-link">Manage <Icon name="arrow-right" size={13} /></Link>}>
        {!mcp.data ? (
          mcp.error ? <ErrorState error={mcp.error} onRetry={mcp.reload} size="compact" /> : <Skeleton height={80} radius={10} />
        ) : (
          <ul className="ov-list">
            {mcp.data.installed.map((c) => (
              <li key={c.client} className="ov-list__row">
                <Icon name={MCP_CLIENT[c.client]?.icon ?? "plug"} size={14} />
                <span className="ov-list__name">{MCP_CLIENT[c.client]?.label ?? c.client}</span>
                <Badge tone={c.present ? "done" : "neutral"} icon={c.present ? "check" : undefined}>
                  {c.present ? "Installed" : "Not installed"}
                </Badge>
              </li>
            ))}
          </ul>
        )}
      </SetCard>

      <SetCard title={<>Open threads <span className="muted">{open.length}</span></>}>
        {open.length === 0 ? (
          <p className="muted ov-empty">No thread in flight.</p>
        ) : (
          <>
            <div className="ov-states">
              {(Object.entries(byState) as [Task["state"], number][]).map(([s, n]) => (
                <span key={s} className="ov-state">
                  <TaskStateChip state={s} /> <span className="muted">{n}</span>
                </span>
              ))}
            </div>
            <ul className="ov-list">
              {open.slice(0, 6).map((t) => (
                <li key={t.id} className="ov-list__row">
                  <span className="mono muted">#{t.number}</span>
                  <Link to={paths.task(pmap[t.projectId]?.slug ?? "", t.number)} className="ov-list__name ov-list__link">
                    {t.title}
                  </Link>
                  <TaskStateChip state={t.state} kind={t.kind} />
                </li>
              ))}
            </ul>
          </>
        )}
      </SetCard>

      <SetCard title={<>Dev servers <span className="muted">{up.length} up</span></>} actions={<Link to={`${paths.tables()}#dev-servers`} className="set-link">Manage <Icon name="arrow-right" size={13} /></Link>}>
        {!view ? (
          <Skeleton height={80} radius={10} />
        ) : servers.length === 0 ? (
          <p className="muted ov-empty">None running.</p>
        ) : (
          <ul className="ov-list">
            {servers.map((s) => (
              <li key={s.id} className="ov-list__row">
                <span className={cx("ov-dot", s.state === "up" ? "is-free" : s.state === "failed" ? "is-error" : s.state === "starting" ? "is-busy" : "is-off")} aria-hidden="true" />
                <span className="ov-list__name">
                  {s.name} <span className="mono muted">:{s.port}</span>
                </span>
                <span className="ov-list__meta">{s.state === "failed" ? (s.error ?? "failed") : `${pmap[s.projectId]?.name ?? ""}${s.memoryMb ? ` · ${s.memoryMb} MB` : ""}`}</span>
              </li>
            ))}
          </ul>
        )}
      </SetCard>
    </div>
  );
}

function T3Card() {
  const t3 = useT3();
  const [pairing, setPairing] = useState(false);
  const s = t3.data;
  const days = s?.tokenExpiresAt ? Math.round((new Date(s.tokenExpiresAt).getTime() - Date.now()) / 86400_000) : null;
  return (
    <SetCard
      title="T3 connection"
      actions={
        s?.connected && (
          <Button size="sm" icon="plug" onClick={() => setPairing(true)}>
            Re-pair
          </Button>
        )
      }
      className="set-card--t3"
    >
      {!s ? (
        t3.error ? <ErrorState error={t3.error} onRetry={t3.reload} size="compact" /> : <Skeleton height={100} radius={10} />
      ) : s.connected ? (
        <>
          <div className="ov-t3">
            <Badge tone="done" dot="live" size="md">
              Connected
            </Badge>
            <span className="ov-t3__env">{s.environmentLabel ?? "T3"}</span>
          </div>
          <dl className="meta ov-meta">
            <div className="meta__row">
              <dt>Server</dt>
              <dd className="mono">{s.baseUrl}</dd>
            </div>
            <div className="meta__row">
              <dt>Version</dt>
              <dd>{s.serverVersion ?? "—"}</dd>
            </div>
            <div className="meta__row">
              <dt>Token</dt>
              <dd>
                {days === null ? "No expiry" : days <= 7 ? <Badge tone="needs">expires in {plural(days, "day")}</Badge> : <>expires <RelativeTime date={s.tokenExpiresAt} /></>}
              </dd>
            </div>
          </dl>
        </>
      ) : (
        <>
          {!s.paired && s.environmentLabel ? (
            <Callout tone="info" title={`T3${s.serverVersion ? ` ${s.serverVersion}` : ""} is running on ${s.environmentLabel}`}>
              Pair vibeboard with it so comments can become T3 threads. Threads wait in the outbox until then.
            </Callout>
          ) : (
            <Callout tone="warning" title="T3 is not connected">
              {s.error ?? "Threads wait in the outbox until it is."}
            </Callout>
          )}
          <T3PairForm compact />
        </>
      )}
      <Dialog open={pairing} onClose={() => setPairing(false)} title="Re-pair with T3" icon="plug" size="md">
        <T3PairForm onDone={() => setPairing(false)} />
      </Dialog>
    </SetCard>
  );
}

// ---------------------------------------------------------------- tables

export function TablesSection() {
  const settings = useSettings().data;
  const tables = useTables().data;
  if (!settings) return <Skeleton height={240} radius={14} />;
  const platforms: Platform[] = ["ios", "android", "web"];
  return (
    <div className="set-stack">
      <SetCard title="Stations" description="A thread works in one of its project's stations: a checkout that keeps its dependencies, build caches and dev servers from one thread to the next, instead of a fresh worktree each time." actions={<Link to={paths.tables()} className="set-link">Open Stations <Icon name="arrow-right" size={13} /></Link>}>
        <SetRow label="Threads work in stations" description="Off: every thread gets its own worktree, and installs there.">
          <Switch hideLabel label="Threads work in stations" checked={settings.stations?.enabled ?? true} onChange={(v) => void saveSettings({ stations: { enabled: v } })} />
        </SetRow>
        <SetRow label="Stations per project" description="Made one by one, as threads need them. A project sets its own with worktree.stations in vibeboard.config.json." htmlFor="stations-max">
          <NumberSetting id="stations-max" label="Stations per project" value={settings.stations?.max ?? 4} min={1} max={6} suffix="at most" onSave={(n) => void saveSettings({ stations: { max: n } })} />
        </SetRow>
        <SetRow label="Park a thread that waits for you" description="When every station is taken, the thread that has waited for you longest gives its station to the next one. Its branch and uncommitted work are kept, and it comes back when you reply to it.">
          <Switch hideLabel label="Park a thread that waits for you" checked={settings.stations?.autoPark ?? true} onChange={(v) => void saveSettings({ stations: { autoPark: v } })} />
        </SetRow>
        <SetRow label="Keep the local stack warm" description="When a thread moves into a station, and while it works, the project's Docker stack is started when it is down (Docker itself too). Only for projects whose captures use the local stack; a stack you stopped stays stopped.">
          <Switch hideLabel label="Keep the local stack warm" checked={settings.stations?.keepStackWarm ?? true} onChange={(v) => void saveSettings({ stations: { keepStackWarm: v } })} />
        </SetRow>
      </SetCard>
      <SetCard title="Tables" description={tables ? `${plural(tables.tables.length, "table")} on this machine.` : undefined} actions={<Link to={paths.tables()} className="set-link">Add, pin or free tables <Icon name="arrow-right" size={13} /></Link>}>
        <SetRow label="Free a held table after" description="A thread keeps its table between captures of the same turn; it is freed when the turn ends or after this idle time." htmlFor="tables-idle">
          <NumberSetting id="tables-idle" label="Idle minutes" value={settings.tables.idleMin} min={1} max={120} suffix="min idle" onSave={(n) => void saveSettings({ tables: { idleMin: n } })} />
        </SetRow>
        {platforms.map((p) => (
          <SetRow key={p} label={`Most ${PLATFORM_LABEL[p]} tables`} description={p === "web" ? "Browser slots run in parallel; each is one flow at a time." : `Each ${p === "android" ? "emulator" : "simulator"} runs one flow at a time.`} htmlFor={`max-${p}`}>
            <NumberSetting id={`max-${p}`} label={`Max ${PLATFORM_LABEL[p]} tables`} value={settings.tables.maxPerPlatform[p] ?? 0} min={0} max={12} onSave={(n) => void saveSettings({ tables: { maxPerPlatform: { ...settings.tables.maxPerPlatform, [p]: n } } })} />
          </SetRow>
        ))}
      </SetCard>
      <SetCard title="Dev servers" description="Started per checkout on allocated ports.">
        <SetRow label="Stop after" description="Idle servers stop; they restart on the next run from that checkout." htmlFor="dev-idle">
          <NumberSetting id="dev-idle" label="Idle minutes" value={settings.devServers.idleMin} min={1} max={240} suffix="min idle" onSave={(n) => void saveSettings({ devServers: { idleMin: n } })} />
        </SetRow>
        <SetRow label="Keep at most" description="Least recently used servers stop first." htmlFor="dev-warm">
          <NumberSetting id="dev-warm" label="Warm servers" value={settings.devServers.maxWarm} min={1} max={20} suffix="warm" onSave={(n) => void saveSettings({ devServers: { maxWarm: n } })} />
        </SetRow>
      </SetCard>
    </div>
  );
}

// ---------------------------------------------------------------- runs

export function RunsSection() {
  const settings = useSettings().data;
  if (!settings) return <Skeleton height={200} radius={14} />;
  return (
    <div className="set-stack">
      <SetCard title="Runs" description="Live and past runs, logs and flow health are on the Runs page." actions={<Link to={paths.runs()} className="set-link">Open Runs <Icon name="arrow-right" size={13} /></Link>}>
        <SetRow label="Capture tries at the end of a turn" description="When a thread's turn ends with changes, vibeboard captures the affected screens from its worktree as the next try.">
          <Switch hideLabel label="Capture tries at the end of a turn" checked={settings.t3.captureOnTurnEnd} onChange={(v) => void saveSettings({ t3: { captureOnTurnEnd: v } })} />
        </SetRow>
        <SetRow label="What a turn-end capture covers" description="Screen only captures the screens the thread was asked about and stops there; Check other screens on a try captures the rest. Apply still checks every screen.">
          <Segmented<"screen" | "app">
            size="sm"
            label="Capture scope"
            value={settings.t3.captureScope ?? "screen"}
            onChange={(v) => void saveSettings({ t3: { captureScope: v } })}
            items={[
              { id: "screen", label: "Screen only" },
              { id: "app", label: "Whole app" },
            ]}
          />
        </SetRow>
        <SetRow label="Heal failed threads on their own" description="When a thread's run fails, vibeboard sends the error, the end of the run log and the agent's last message back to the agent (the Self-heal prompt) so it finds the cause and fixes it. A launch T3 refused is relaunched. Missing sign-ins and threads you stopped are left to you.">
          <Switch hideLabel label="Heal failed threads on their own" checked={settings.t3.autoHeal} onChange={(v) => void saveSettings({ t3: { autoHeal: v } })} />
        </SetRow>
        <SetRow label="Automatic heals per thread" description="After this many, the thread waits for you; Heal with AI on the thread still works." htmlFor="heal-max">
          <NumberSetting id="heal-max" label="Automatic heals per thread" value={settings.t3.maxHealAttempts} min={0} max={10} suffix="heals" onSave={(n) => void saveSettings({ t3: { maxHealAttempts: n } })} />
        </SetRow>
      </SetCard>
      <SetCard title="Visual diff" description="A new shot becomes a new version only when it differs enough from the current one; otherwise it confirms the current version.">
        <SetRow label="Pixel threshold" description="How different a pixel must be to count (0 = any change, 1 = never)." htmlFor="diff-th">
          <NumberSetting id="diff-th" label="Pixel threshold" value={settings.diff.threshold} min={0} max={1} step={0.01} onSave={(n) => void saveSettings({ diff: { threshold: n } })} />
        </SetRow>
        <SetRow label="Changed area" description="The share of pixels that must change for a new version." htmlFor="diff-min">
          <NumberSetting id="diff-min" label="Minimum changed percent" value={settings.diff.minChangedPercent} min={0} max={100} step={0.1} suffix="%" onSave={(n) => void saveSettings({ diff: { minChangedPercent: n } })} />
        </SetRow>
      </SetCard>
    </div>
  );
}

// ---------------------------------------------------------------- models

export function ModelsSection() {
  const settings = useSettings().data;
  const catalog = useCatalog();
  const { data: projects } = useProjects();
  const [prompts, setPrompts] = useState<PromptTemplate[] | null>(null);
  useEffect(() => {
    let live = true;
    api
      .prompts(projects?.[0]?.slug)
      .then((p) => live && setPrompts(p))
      .catch(() => live && setPrompts([]));
    return () => {
      live = false;
    };
  }, [projects]);
  if (!settings) return <Skeleton height={240} radius={14} />;
  const overrides = (prompts ?? []).filter((p) => p.model || p.runtimeMode);
  return (
    <div className="set-stack">
      <SetCard title="New threads" description="What vibeboard launches T3 threads with, unless a template says otherwise.">
        {!catalog && <Callout tone="info">The model list comes from T3; connect T3 to choose.</Callout>}
        <SetRow label="Model · variant" description="T3 default uses whatever T3 itself would pick.">
          <ModelPicker value={settings.t3.defaultModel} onChange={(m) => void saveSettings({ t3: { defaultModel: m } })} catalog={catalog} allowDefault defaultLabel="T3 default" label="Default model" />
        </SetRow>
        <SetRow label="Runtime mode" description="How much the agent may do without asking. Approval modes show requests on the thread (Needs you)." htmlFor="rt-mode">
          <Select
            id="rt-mode"
            size="sm"
            label="Runtime mode"
            hideLabel
            value={settings.t3.runtimeMode ?? ""}
            onChange={(e) => void saveSettings({ t3: { runtimeMode: (e.target.value || null) as RuntimeMode | null } })}
            options={[{ value: "", label: "T3 default" }, ...RUNTIME_MODES.map((r) => ({ value: r.value, label: r.label }))]}
          />
        </SetRow>
        <SetRow label="Where threads run" description="A worktree per thread keeps your checkout untouched (recommended). Root works in the main checkout.">
          <Segmented<"worktree" | "root">
            size="sm"
            label="Thread mode"
            value={settings.t3.taskMode}
            onChange={(v) => void saveSettings({ t3: { taskMode: v } })}
            items={[
              { id: "worktree", label: "Own worktree" },
              { id: "root", label: "Main checkout" },
            ]}
          />
        </SetRow>
      </SetCard>
      <SetCard title="Per-template overrides" actions={<Link to={paths.settings("prompts")} className="set-link">Edit prompts <Icon name="arrow-right" size={13} /></Link>}>
        {!prompts ? (
          <Skeleton height={120} radius={10} />
        ) : overrides.length === 0 ? (
          <p className="muted ov-empty">Every template uses the defaults above.</p>
        ) : (
          <ul className="ov-list">
            {overrides.map((p) => (
              <li key={p.name} className="ov-list__row">
                <span className="ov-list__name">{p.title}</span>
                <span className="ov-list__meta ov-list__chips">
                  <ModelBadge selection={p.model} catalog={catalog} />
                  {p.runtimeMode && <Badge tone="neutral">{RUNTIME_MODES.find((r) => r.value === p.runtimeMode)?.label}</Badge>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </SetCard>
    </div>
  );
}

// ---------------------------------------------------------------- git

export function GitSection() {
  const settings = useSettings().data;
  if (!settings) return <Skeleton height={280} radius={14} />;
  const g = settings.git;
  return (
    <div className="set-stack">
      <SetCard title="Apply" description="vibeboard never touches your index, working tree or branches unless you ask from the Git panel: it lands tries with plumbing and fast-forward-only merges.">
        <SetRow label="Apply as" description="Ask shows both in the Apply dialog.">
          <Segmented<"merge" | "pr" | "ask">
            size="sm"
            label="Apply mode"
            value={g.applyMode}
            onChange={(v) => void saveSettings({ git: { applyMode: v } })}
            items={[
              { id: "merge", label: "Merge" },
              { id: "pr", label: "Pull request" },
              { id: "ask", label: "Ask" },
            ]}
          />
        </SetRow>
        <SetRow label="Push after apply" description="Ask leaves a Push switch in the Apply dialog. A rejected push keeps the commit local with Retry and Open PR.">
          <Segmented<"ask" | "always" | "never">
            size="sm"
            label="Push policy"
            value={g.pushPolicy}
            onChange={(v) => void saveSettings({ git: { pushPolicy: v } })}
            items={[
              { id: "ask", label: "Ask" },
              { id: "always", label: "Always" },
              { id: "never", label: "Never" },
            ]}
          />
        </SetRow>
      </SetCard>
      <SetCard title="Cleanup">
        <SetRow label="Remove thread worktrees after" description="Grace period after Apply or Discard (never forced; a changed worktree is snapshotted first)." htmlFor="git-grace">
          <NumberSetting id="git-grace" label="Grace hours" value={g.cleanupGraceHours} min={0} max={720} suffix="hours" onSave={(n) => void saveSettings({ git: { cleanupGraceHours: n } })} />
        </SetRow>
        <SetRow label="Keep try refs for" description="refs/vibeboard/tasks/* of finished threads, so old tries can still be compared." htmlFor="git-keep">
          <NumberSetting id="git-keep" label="Days to keep try refs" value={g.keepTryRefsDays} min={1} max={365} suffix="days" onSave={(n) => void saveSettings({ git: { keepTryRefsDays: n } })} />
        </SetRow>
      </SetCard>
      <SetCard title="Recapture">
        <SetRow label="Recapture on commit" description="A new commit on the main checkout's branch that changes an app's inputs queues its affected flows.">
          <Switch hideLabel label="Recapture on commit" checked={g.autoRecaptureOnCommit} onChange={(v) => void saveSettings({ git: { autoRecaptureOnCommit: v } })} />
        </SetRow>
        <SetRow label="Capture uncommitted edits automatically" description="Off: edits only mark screens stale and Capture uncommitted is a button.">
          <Switch hideLabel label="Capture uncommitted edits automatically" checked={g.autoCaptureUncommitted} onChange={(v) => void saveSettings({ git: { autoCaptureUncommitted: v } })} />
        </SetRow>
        <SetRow label="Recapture after saving a file" description="After a save in the board's code editor, the screens the file affects are captured again. Off: they are marked stale with a Recapture button.">
          <Switch hideLabel label="Recapture after saving a file" checked={g.recaptureOnSave} onChange={(v) => void saveSettings({ git: { recaptureOnSave: v } })} />
        </SetRow>
      </SetCard>
      <SetCard title="Git panel" description="The board's Git tab stages, commits, stashes and switches branches in your checkouts when you click; a commit never pushes.">
        <SetRow
          label="Allow pushing from the board"
          description={g.pushPolicy === "never" ? "Push after apply is Never, so the Git tab shows no Push whatever this says." : `Adds Push to the Git tab${g.pushPolicy === "ask" ? ", which asks first (Push after apply: Ask)" : ""}. Never a force push.`}
        >
          <Switch hideLabel label="Allow pushing from the board" checked={g.boardPush} onChange={(v) => void saveSettings({ git: { boardPush: v } })} />
        </SetRow>
      </SetCard>
    </div>
  );
}

// ---------------------------------------------------------------- notifications

export function NotificationsSection() {
  const settings = useSettings().data;
  const supported = typeof Notification !== "undefined";
  const [perm, setPerm] = useState<NotificationPermission | "unsupported">(supported ? Notification.permission : "unsupported");
  if (!settings) return <Skeleton height={200} radius={14} />;
  return (
    <div className="set-stack">
      <SetCard title="Where to tell you" description="Try ready, run failed, guest comment waiting, thread needs you, unexpected change, applied, PR merged, push failed. Always in the inbox.">
        <SetRow
          label="Browser notifications"
          description={
            perm === "unsupported"
              ? "This browser doesn't support notifications."
              : perm === "denied"
                ? "Blocked for this site: allow notifications in the browser's site settings."
                : perm === "default"
                  ? "Shown while this tab is in the background. The browser asks for permission first."
                  : "Shown while this tab is in the background."
          }
        >
          <span className="set-inline">
            {perm === "default" && (
              <Button size="sm" icon="bell" onClick={async () => setPerm(await Notification.requestPermission())}>
                Allow
              </Button>
            )}
            <Switch hideLabel label="Browser notifications" checked={settings.notifications.browser && perm === "granted"} disabled={perm !== "granted"} onChange={(v) => void saveSettings({ notifications: { browser: v } })} />
          </span>
        </SetRow>
        <SetRow label="macOS notifications" description="From the daemon, so they show even when no vibeboard tab is open.">
          <Switch hideLabel label="macOS notifications" checked={settings.notifications.macos} onChange={(v) => void saveSettings({ notifications: { macos: v } })} />
        </SetRow>
      </SetCard>
    </div>
  );
}

// ---------------------------------------------------------------- MCP

export function McpSection() {
  const mcp = useMcpInfo();
  const [installing, setInstalling] = useState<string | null>(null);
  const [reveal, setReveal] = useState(false);
  if (mcp.error && !mcp.data) return <ErrorState title="Couldn't read the MCP setup" error={mcp.error} onRetry={mcp.reload} />;
  if (!mcp.data) return <Skeleton height={280} radius={14} />;
  const d = mcp.data;
  return (
    <div className="set-stack">
      <SetCard title="Clients" description="Registered at user scope with an absolute path, so every T3 worktree and every provider gets the vibeboard tools.">
        <ul className="mcp-clients">
          {d.installed.map((c) => {
            const meta = MCP_CLIENT[c.client] ?? { label: c.client, icon: "plug" as IconName };
            return (
              <li key={c.client} className="mcp-client">
                <span className="mcp-client__icon" aria-hidden="true">
                  <Icon name={meta.icon} size={16} />
                </span>
                <span className="mcp-client__text">
                  <span className="mcp-client__name">{meta.label}</span>
                  <span className="mono muted mcp-client__path">{c.path}</span>
                </span>
                <Badge tone={c.present ? "done" : "neutral"} icon={c.present ? "check" : undefined}>
                  {c.present ? "Installed" : "Not installed"}
                </Badge>
                <Button
                  size="sm"
                  variant={c.present ? "ghost" : "primary"}
                  loading={installing === c.client}
                  onClick={async () => {
                    setInstalling(c.client);
                    const ok = await action(() => api.installMcp(c.client as "claude-code" | "codex" | "claude-desktop"), { success: `vibeboard MCP installed for ${meta.label}` });
                    setInstalling(null);
                    if (ok) mcp.reload();
                  }}
                >
                  {c.present ? "Reinstall" : "Install"}
                </Button>
              </li>
            );
          })}
        </ul>
      </SetCard>
      <SetCard title="Connect by hand">
        <SetRow label="stdio" description="A thin pipe to the daemon; it starts the daemon if needed." stack>
          <span className="copy-field">
            <code className="mono">{d.stdioCommand}</code>
            <CopyButton text={d.stdioCommand} label="Copy stdio command" />
          </span>
        </SetRow>
        <SetRow label="Streamable HTTP" description="Send the token as a bearer token." stack>
          <span className="copy-field">
            <code className="mono">{d.httpUrl}</code>
            <CopyButton text={d.httpUrl} label="Copy HTTP endpoint" />
          </span>
        </SetRow>
        <SetRow label="Token" description="Owner only. Anyone with it can act as you over MCP." stack>
          {d.token ? (
            <span className="copy-field">
              <code className="mono">{reveal ? d.token : `${d.token.slice(0, 8)}${"•".repeat(16)}`}</code>
              <IconButton icon={reveal ? "eye-off" : "eye"} label={reveal ? "Hide token" : "Reveal token"} size="sm" onClick={() => setReveal((v) => !v)} />
              <CopyButton text={d.token} label="Copy token" />
            </span>
          ) : (
            <span className="muted">No token (loopback only).</span>
          )}
        </SetRow>
      </SetCard>
    </div>
  );
}

// ---------------------------------------------------------------- appearance

export function AppearanceSection() {
  const { theme } = useTheme();
  const options: { id: "light" | "dark" | "system"; label: string; icon: IconName }[] = [
    { id: "light", label: "Light", icon: "sun" },
    { id: "dark", label: "Dark", icon: "moon" },
    { id: "system", label: "System", icon: "sun-moon" },
  ];
  return (
    <SetCard title="Theme" description="System follows your OS. Shortcut: toggle from the account menu or the command palette.">
      <div className="themes" role="radiogroup" aria-label="Theme">
        {options.map((o) => (
          <button key={o.id} type="button" role="radio" aria-checked={theme === o.id} className={cx("theme-opt", theme === o.id && "is-selected")} onClick={() => setTheme(o.id)}>
            <span className={cx("theme-opt__preview", `theme-opt__preview--${o.id}`)} aria-hidden="true">
              <span className="theme-opt__bar" />
              <span className="theme-opt__card" />
              <span className="theme-opt__card theme-opt__card--2" />
              <span className="theme-opt__pin" />
            </span>
            <span className="theme-opt__label">
              <Icon name={o.icon} size={14} /> {o.label}
              {theme === o.id && <Icon name="check" size={14} stroke={2.4} className="theme-opt__check" />}
            </span>
          </button>
        ))}
      </div>
    </SetCard>
  );
}

// ---------------------------------------------------------------- about

export function AboutSection() {
  const [version, setVersion] = useState<string | null>(null);
  const [err, setErr] = useState(false);
  const { data: projects } = useProjects();
  const t3 = useT3().data;
  useEffect(() => {
    api
      .health()
      .then((h) => setVersion(h.version))
      .catch(() => setErr(true));
  }, []);
  return (
    <div className="set-stack">
      <SetCard className="about">
        <div className="about__brand">
          <LogoMark size={64} />
          <div>
            <div className="about__name">vibeboard</div>
            <div className="about__tag">The visual layer over T3 Code: every screen of your app, captured by its e2e flows, on a board you comment on.</div>
          </div>
        </div>
        <dl className="meta about__meta">
          <div className="meta__row">
            <dt>Version</dt>
            <dd className="mono">{version ?? (err ? "daemon not reachable" : "…")}</dd>
          </div>
          <div className="meta__row">
            <dt>Projects</dt>
            <dd>{projects ? plural(projects.length, "project") : "…"}</dd>
          </div>
          <div className="meta__row">
            <dt>T3</dt>
            <dd>{t3 ? (t3.connected ? `${t3.environmentLabel ?? "connected"} · ${t3.serverVersion ?? ""}` : "not connected") : "…"}</dd>
          </div>
        </dl>
        <div className="about__links">
          <Button size="sm" icon="keyboard" onClick={() => openShortcuts()}>
            Keyboard shortcuts
          </Button>
          <Link to={paths.settings("mcp")} className="btn btn--ghost btn--sm">
            <span className="btn__label">MCP setup</span>
          </Link>
        </div>
        <p className="about__credits muted">Set in Inter (SIL Open Font License). Local first: your code, screenshots and logs stay on this machine.</p>
      </SetCard>
    </div>
  );
}

