// Stations (/stations, and its old address /tables): each project's stations with their whole chain (code,
// dependencies, dev servers, stack, devices) and the threads in them; then the machine's devices (every table with a
// live thumbnail, who holds it and for how long), the queue, and the dev servers per checkout.
import { useEffect, useMemo, useState } from "react";
import type { DevServer, Platform, Table, TableQueueEntry } from "../../../src/shared/types";
import { warmLabel } from "../../../src/shared/station";
import { api } from "../api";
import { Link, paths } from "../router";
import { Page, PageSection } from "../shell/Page";
import { EnvChip } from "../setup/EnvChip";
import { StackLine, StationCard } from "../stations/Stations";
import { useAllStations } from "../stations/store";
import { action, useAppStore, useCatalog, useProjects, useRuns, useTables, useTask } from "../state";
import {
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  Elapsed,
  EmptyState,
  ErrorState,
  Icon,
  IconButton,
  Menu,
  ModelBadge,
  RelativeTime,
  Segmented,
  Select,
  Skeleton,
  TextField,
  ThreadStateChip,
  cx,
  plural,
  useIsPhone,
  type Tone,
} from "../ui";
import { PLATFORM_ICON, PLATFORM_LABEL, ProjectChip, shortPath, useProjectMap } from "./common";
import "./pages.css";

const DEVICE_STATE: Record<Table["device"]["state"], { label: string; tone: Tone }> = {
  booted: { label: "Booted", tone: "done" },
  booting: { label: "Booting", tone: "agent" },
  shutdown: { label: "Shut down", tone: "stale" },
  missing: { label: "Missing", tone: "error" },
  unknown: { label: "Unknown", tone: "neutral" },
};

const DEVICE_TYPES: Record<Platform, { value: string; label: string }[]> = {
  ios: [
    { value: "iPhone 17 Pro", label: "iPhone 17 Pro (390 × 844)" },
    { value: "iPhone 17 Pro Max", label: "iPhone 17 Pro Max (440 × 956)" },
    { value: "iPhone SE (3rd generation)", label: "iPhone SE (375 × 667)" },
    { value: "iPad Air 13-inch (M3)", label: "iPad Air 13-inch" },
  ],
  android: [
    { value: "pixel_9", label: "Pixel 9 (412 × 924)" },
    { value: "pixel_7", label: "Pixel 7 (412 × 915)" },
    { value: "pixel_9_pro_fold", label: "Pixel 9 Pro Fold" },
    { value: "pixel_tablet", label: "Pixel Tablet" },
  ],
  web: [
    { value: "chromium-1440x900", label: "Chromium · desktop 1440 × 900" },
    { value: "chromium-390x844", label: "Chromium · phone 390 × 844" },
  ],
};

function useVisibleTicker(ms: number): number {
  const [t, setT] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === "visible") setT(Date.now());
    }, ms);
    return () => clearInterval(id);
  }, [ms]);
  return t;
}

export function TablesPage() {
  const res = useTables();
  const view = res.data;
  const phone = useIsPhone();
  const bust = useVisibleTicker(3000);
  const [adding, setAdding] = useState(false);
  useRuns(null);

  const counts = useMemo(() => {
    const t = view?.tables ?? [];
    const down = t.filter((x) => x.health !== "ok" || x.device.state === "missing").length;
    // A table a warm-up holds at a warm screen is free: any run takes it at once.
    const busy = t.filter((x) => x.lease && !x.warm && x.health === "ok").length;
    return { total: t.length, free: t.length - down - busy, busy, down };
  }, [view]);

  return (
    <Page
      title="Stations"
      width="wide"
      actions={
        <Button icon="plus" onClick={() => setAdding(true)}>
          {phone ? "Add" : "Add devices"}
        </Button>
      }
    >
      <ProjectStations />
      {res.status === "error" && !view ? (
        <ErrorState size="page" title="Couldn't load the tables" error={res.error} onRetry={res.reload} />
      ) : (
        <>
          <h2 className="page-section__title stn-devices-title" id="devices">
            Devices
          </h2>
          <div className="tables__summary" aria-live="polite">
            {view ? (
              <>
                <span className="tables__sum-item">
                  <strong>{counts.total}</strong> {counts.total === 1 ? "table" : "tables"}
                </span>
                <Badge tone="done" dot>
                  {counts.free} free
                </Badge>
                <Badge tone="agent" dot>
                  {counts.busy} busy
                </Badge>
                <Badge tone={counts.down ? "error" : "neutral"} dot>
                  {counts.down} down
                </Badge>
                <span className="tables__hint">One flow at a time per table. Thread captures go first, then manual runs, then automatic ones.</span>
              </>
            ) : (
              <Skeleton width={320} height={22} />
            )}
          </div>

          {!view ? (
            <div className="tables__grid">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} height={420} radius={16} />
              ))}
            </div>
          ) : view.tables.length === 0 ? (
            <EmptyState
              size="page"
              icon="table"
              title="No tables yet"
              actions={
                <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
                  Add tables
                </Button>
              }
            >
              A table is a simulator, an emulator or a browser slot that runs one flow at a time. vibeboard creates <code>vibeboard-ios-1</code> or <code>vibeboard-android-1</code>… and installs your dev build on it.
            </EmptyState>
          ) : (
            <ul className="tables__grid">
              {view.tables.map((t) => (
                <TableCard key={t.id} t={t} bust={bust} />
              ))}
            </ul>
          )}

          <PageSection id="queue" title={<span className="runs__title">Queue {view && view.queue.length > 0 && <Badge tone="stale">{view.queue.length}</Badge>}</span>} description="Runs waiting for a free table of their platform.">
            {view && <Queue queue={view.queue} />}
          </PageSection>

          <PageSection id="dev-servers" title="Dev servers" description="Started from one checkout on allocated ports, stopped after 10 idle minutes. Before each run vibeboard checks the server's cwd is the run's checkout.">
            {view && <DevServers servers={view.devServers} />}
          </PageSection>
        </>
      )}
      <AddTablesDialog open={adding} onClose={() => setAdding(false)} />
    </Page>
  );
}

// ---------------------------------------------------------------- stations

/** Every project's stations: the ones made so far, each with its chain. A project with none yet gets one line. */
function ProjectStations() {
  const { views } = useAllStations();
  if (!views) return <Skeleton height={180} radius={12} />;
  const shown = views.filter((v) => v.enabled);
  if (shown.length === 0) return null;
  return (
    <section className="stn-projects" aria-label="Stations by project">
      {shown.map((v) => {
        const made = v.stations.filter((s) => s.phase !== "empty");
        return (
          <div key={v.projectId} className="stn-project">
            <header className="stn-project__head">
              <Link to={paths.board(v.slug)} className="stn-project__name">
                {v.name}
              </Link>
              <span className="stn-project__meta">{made.length === 0 ? "No station yet: the first thread makes one, and it stays warm for the next." : `${made.length} of ${v.max} ${v.max === 1 ? "station" : "stations"}`}</span>
              <span className="stn-project__space" />
              <StackLine slug={v.slug} stack={v.stack} compact />
            </header>
            {v.waiting.length > 0 && (
              <div className="stn-waiting" role="status">
                {v.waiting.map((w) => (
                  <span key={w.taskId}>
                    #{w.number} {w.title} waits for a station
                  </span>
                ))}
              </div>
            )}
            {made.length > 0 && (
              <div className="stn-grid">
                {made.map((s) => (
                  <StationCard key={s.n} view={v} station={s} stack={false} />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

// ---------------------------------------------------------------- table card

/** Browser slots are headless: there is no device screen to mirror. */
function TableThumb({ t, bust }: { t: Table; bust: number }) {
  if (t.platform !== "web") return <LiveThumb t={t} bust={bust} />;
  return (
    <div className="tcard__screen is-web is-slot">
      <span className="tcard__off">
        <Icon name="monitor" size={18} />
        {t.warm ? `Headless browser held at ${warmLabel({ title: t.warm.screenTitle, roleTitle: t.warm.roleTitle })}` : t.lease ? "Running a flow in a headless browser" : "Headless browser slot"}
      </span>
    </div>
  );
}

function LiveThumb({ t, bust }: { t: Table; bust: number }) {
  const live = t.device.state === "booted" && t.health === "ok";
  const target = api.tableThumbnailUrl(t.id, live ? bust : 0);
  const [shown, setShown] = useState(target);
  useEffect(() => {
    if (target === shown) return;
    let ok = true;
    const img = new Image();
    img.onload = () => ok && setShown(target);
    img.src = target;
    return () => {
      ok = false;
    };
  }, [target, shown]);
  const phoneish = t.platform !== "web";
  return (
    <div className={cx("tcard__screen", phoneish ? "is-phone" : "is-web", !live && "is-off")}>
      <img src={shown} alt={`Live view of ${t.name}`} className="tcard__img" decoding="async" />
      {live ? (
        <span className="tcard__live">
          <span className="tcard__live-dot" aria-hidden="true" /> Live
        </span>
      ) : (
        <span className="tcard__off">
          <Icon name={t.device.state === "missing" ? "warning" : "eye-off"} size={18} />
          {t.device.state === "booting" ? "Booting…" : t.device.state === "missing" ? "Device missing" : t.health !== "ok" ? "Unhealthy" : "Not running"}
        </span>
      )}
    </div>
  );
}

function TableCard({ t, bust }: { t: Table; bust: number }) {
  const { data: projects } = useProjects();
  const pmap = useProjectMap();
  const [confirm, setConfirm] = useState<"free" | "remove" | null>(null);
  const [busy, setBusy] = useState(false);
  const ds = DEVICE_STATE[t.device.state];
  const holder = t.lease?.holder;
  const stackSlug = pmap[t.projectId ?? holder?.projectId ?? ""]?.slug ?? null;
  const devServers = useAppStore((s) => s.tables?.devServers) ?? [];
  const server = t.pointedAt ? devServers.find((d) => t.pointedAt?.startsWith(d.url) || d.url === t.pointedAt) : null;

  const doFree = async () => {
    setBusy(true);
    await action(() => api.freeTable(t.id), { success: `${t.name} is free` });
    setBusy(false);
    setConfirm(null);
  };
  const doRemove = async () => {
    setBusy(true);
    await action(() => api.removeTable(t.id), { success: `${t.name} removed` });
    setBusy(false);
    setConfirm(null);
  };

  return (
    <li className={cx("tcard", holder && !t.warm && "is-held", t.health !== "ok" && "is-down")}>
      <TableThumb t={t} bust={bust} />
      <div className="tcard__body">
        <header className="tcard__head">
          <Icon name={PLATFORM_ICON[t.platform]} size={15} />
          <h3 className="tcard__name">{t.name}</h3>
          <Badge tone={ds.tone} size="sm">
            {ds.label}
          </Badge>
          <Menu
            label={`${t.name} actions`}
            items={[
              { id: "free", label: "Free this table", icon: "unlock", disabled: !t.lease, onSelect: () => setConfirm("free") },
              { type: "separator" },
              { id: "remove", label: "Remove table", icon: "trash", danger: true, onSelect: () => setConfirm("remove") },
            ]}
            trigger={(p) => <IconButton {...p} icon="more" label={`${t.name} actions`} size="sm" />}
          />
        </header>
        <div className="tcard__device">
          {t.device.name}
          {t.device.runtime && <span className="muted"> · {t.device.runtime}</span>}
        </div>
        {stackSlug && <EnvChip project={stackSlug} />}

        {t.health !== "ok" && (
          <div className="tcard__health">
            <Icon name="warning" size={14} />
            <span>{t.healthReason ?? (t.health === "setup" ? "Setting up" : "Unhealthy")}</span>
          </div>
        )}

        <dl className="tcard__facts">
          <div>
            <dt>Pinned to</dt>
            <dd>
              <Select
                size="sm"
                label={`Pin ${t.name} to a project`}
                hideLabel
                value={t.projectId ?? ""}
                onChange={(e) => void action(() => api.updateTable(t.id, { projectId: e.target.value || null }), { success: e.target.value ? `${t.name} pinned` : `${t.name} shared` })}
                options={[{ value: "", label: "Shared (any project)" }, ...(projects ?? []).map((p) => ({ value: p.id, label: p.name }))]}
              />
            </dd>
          </div>
          <div>
            <dt>Points at</dt>
            <dd className="mono tcard__url">{t.pointedAt ?? <span className="muted">—</span>}</dd>
          </div>
          {(t.lease?.checkout || server) && (
            <div>
              <dt>Checkout</dt>
              <dd className="mono tcard__url" title={t.lease?.checkout ?? server?.checkout}>
                {shortPath(t.lease?.checkout ?? server?.checkout, 2)}
              </dd>
            </div>
          )}
        </dl>

        <div className="tcard__holder">
          {t.warm ? (
            <div className="holder">
              <Badge tone="done" icon="zap">
                warm · {warmLabel({ title: t.warm.screenTitle, roleTitle: t.warm.roleTitle })}
              </Badge>
              <span className="muted">Held at the warm screen. The next run of its platform takes it at once.</span>
            </div>
          ) : !t.lease ? (
            <div className="holder holder--free">
              {t.health === "ok" ? (
                <Badge tone="done" icon="check">
                  Free
                </Badge>
              ) : (
                <Badge tone="error" icon="error">
                  Down
                </Badge>
              )}
              <span className="muted">{t.health === "ok" ? "Takes the next run of its platform" : "Not taking runs until it is fixed"}</span>
            </div>
          ) : holder?.kind === "task" && holder.taskId ? (
            <TaskHolder taskId={holder.taskId} projectSlug={pmap[holder.projectId]?.slug ?? null} since={t.lease.acquiredAt} scope={t.lease.scope} />
          ) : holder?.kind === "run" && holder.runId ? (
            <RunHolder runId={holder.runId} label={holder.label} since={t.lease.acquiredAt} project={pmap[holder.projectId]} />
          ) : (
            <div className="holder">
              <div className="holder__line">
                <Icon name="lock" size={14} />
                <span className="holder__title">{holder?.label ?? "Held manually"}</span>
              </div>
              <div className="holder__meta">
                Held for <Elapsed since={t.lease!.acquiredAt} /> · until you free it
              </div>
            </div>
          )}
          {t.lease && (
            <Button size="sm" icon="unlock" onClick={() => setConfirm("free")} className="tcard__free">
              Free
            </Button>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirm === "free"}
        onClose={() => setConfirm(null)}
        onConfirm={() => void doFree()}
        busy={busy}
        danger
        title={`Free ${t.name}?`}
        confirmLabel="Free table"
      >
        {t.warm ? "The warm-up ends. " : holder?.kind === "run" ? "The run on it is cancelled. " : holder?.kind === "task" ? "The task loses its table; its next capture queues for one again. " : ""}
        vibeboard kills the run's process group and any leftover xcodebuild or driver processes on this device.
      </ConfirmDialog>
      <ConfirmDialog open={confirm === "remove"} onClose={() => setConfirm(null)} onConfirm={() => void doRemove()} busy={busy} danger title={`Remove ${t.name}?`} confirmLabel="Remove">
        {t.platform === "web" ? "The browser slot goes." : t.platform === "android" ? "The emulator (its AVD) is deleted." : "The simulator is deleted."} Runs that need this platform wait for another table.
      </ConfirmDialog>
    </li>
  );
}

function TaskHolder({ taskId, projectSlug, since, scope }: { taskId: string; projectSlug: string | null; since: string; scope: string }) {
  const task = useTask(taskId).data;
  const catalog = useCatalog();
  if (!task) return <Skeleton height={56} radius={10} />;
  const th = task.thread;
  return (
    <div className="holder">
      <div className="holder__line">
        <Icon name="sparkle" size={14} className="holder__agent" />
        {projectSlug ? (
          <Link to={paths.task(projectSlug, task.number)} className="holder__title">
            Task #{task.number}
          </Link>
        ) : (
          <span className="holder__title">Thread #{task.number}</span>
        )}
        {th && <ThreadStateChip state={th.state} />}
      </div>
      <div className="holder__thread" title={th?.title ?? task.title}>
        <span className="holder__t3">T3</span> {th?.title ?? task.title}
      </div>
      <div className="holder__meta">
        <ModelBadge selection={th?.model ?? task.model} catalog={catalog} />
        <span>
          held <Elapsed since={since} />
        </span>
        <span>{scope === "turn" ? "until the turn ends" : scope === "run" ? "for the run" : "manual"}</span>
      </div>
    </div>
  );
}

function RunHolder({ runId, label, since, project }: { runId: string; label: string; since: string; project?: { name: string; color: string; slug: string } }) {
  const run = useAppStore((s) => s.runs[runId]);
  const step = run?.progress;
  return (
    <div className="holder">
      <div className="holder__line">
        <Icon name="play" size={14} />
        <Link to={project ? paths.projectRuns(project.slug) : paths.runs()} className="holder__title">
          {label}
        </Link>
      </div>
      {step?.step && (
        <div className="holder__thread">
          Step {step.stepIndex}
          {step.stepCount ? ` of ${step.stepCount}` : ""} · <span className="mono">{step.step}</span>
        </div>
      )}
      <div className="holder__meta">
        {project && <ProjectChip project={project} size={14} />}
        <span>
          held <Elapsed since={since} />
        </span>
        <span>for the run</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- queue, dev servers

function Queue({ queue }: { queue: TableQueueEntry[] }) {
  const pmap = useProjectMap();
  if (queue.length === 0)
    return (
      <div className="runs__idle">
        <Icon name="check-circle" size={18} />
        <span>No run is waiting for a table.</span>
      </div>
    );
  const order = { task: 0, manual: 1, auto: 2 };
  const list = [...queue].sort((a, b) => order[a.priority] - order[b.priority] || (a.queuedAt < b.queuedAt ? -1 : 1));
  return (
    <div className="dtable-wrap">
      <table className="dtable">
        <thead>
          <tr>
            <th>#</th>
            <th>Priority</th>
            <th>Run</th>
            <th>Project</th>
            <th>Platform</th>
            <th className="num">Waiting</th>
          </tr>
        </thead>
        <tbody>
          {list.map((q, i) => (
            <tr key={q.runId}>
              <td className="muted">{i + 1}</td>
              <td>
                <Badge tone={q.priority === "task" ? "try" : q.priority === "manual" ? "agent" : "neutral"}>{q.priority}</Badge>
              </td>
              <td className="dtable__main">{q.label}</td>
              <td>
                <ProjectChip project={pmap[q.projectId]} />
              </td>
              <td>
                <span className="iconline">
                  <Icon name={PLATFORM_ICON[q.platform]} size={13} /> {PLATFORM_LABEL[q.platform]}
                </span>
              </td>
              <td className="num nowrap">
                <Elapsed since={q.queuedAt} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const SERVER_STATE: Record<DevServer["state"], { label: string; tone: Tone; live?: boolean }> = {
  starting: { label: "Starting", tone: "agent", live: true },
  up: { label: "Up", tone: "done" },
  down: { label: "Stopped", tone: "stale" },
  failed: { label: "Failed", tone: "error" },
};

function DevServers({ servers }: { servers: DevServer[] }) {
  const pmap = useProjectMap();
  const [stopping, setStopping] = useState<string | null>(null);
  const groups = useMemo(() => {
    const m = new Map<string, DevServer[]>();
    for (const s of servers) m.set(s.checkout, [...(m.get(s.checkout) ?? []), s]);
    return [...m.entries()];
  }, [servers]);
  if (servers.length === 0) return <EmptyState icon="terminal" title="No dev servers" size="compact">They start on the first run from a checkout.</EmptyState>;
  return (
    <div className="devs">
      {groups.map(([checkout, list]) => {
        const project = pmap[list[0].projectId];
        const running = list.some((s) => s.state === "up" || s.state === "starting");
        const worktree = /worktrees|\.t3\//.test(checkout);
        return (
          <section key={checkout} className="devs__group" aria-label={`Dev servers of ${checkout}`}>
            <header className="devs__head">
              <ProjectChip project={project} />
              <span className="devs__checkout mono" title={checkout}>
                {shortPath(checkout, 3)}
              </span>
              {worktree && <Badge tone="agent">thread worktree</Badge>}
              <span className="devs__spacer" />
              <Button
                size="sm"
                icon="stop"
                disabled={!running}
                loading={stopping === checkout}
                onClick={async () => {
                  setStopping(checkout);
                  await action(() => api.stopDevServers(checkout), { success: "Dev servers stopped" });
                  setStopping(null);
                }}
              >
                Stop
              </Button>
            </header>
            <ul className="devs__list">
              {list.map((s) => {
                const st = SERVER_STATE[s.state];
                return (
                  <li key={s.id} className="devs__row">
                    <span className="devs__name">
                      <Icon name="terminal" size={14} /> {s.name}
                    </span>
                    <Badge tone={st.tone} live={st.live}>
                      {st.label}
                    </Badge>
                    <a className="devs__port mono" href={s.state === "up" ? s.url : undefined} target="_blank" rel="noreferrer noopener" aria-disabled={s.state !== "up"}>
                      :{s.port}
                    </a>
                    <span className="devs__mem">{s.memoryMb !== null ? `${s.memoryMb} MB` : "—"}</span>
                    <span className="devs__used muted">{s.lastUsedAt ? <>used <RelativeTime date={s.lastUsedAt} /></> : "never used"}</span>
                    {s.error && <span className="devs__err">{s.error}</span>}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- add tables

function AddTablesDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { data: projects } = useProjects();
  const [platform, setPlatform] = useState<Platform>("ios");
  const [count, setCount] = useState("1");
  const [device, setDevice] = useState(DEVICE_TYPES.ios[0].value);
  const [project, setProject] = useState("");
  const [busy, setBusy] = useState(false);
  const n = Number(count);
  const valid = Number.isInteger(n) && n >= 1 && n <= 8;
  useEffect(() => {
    setDevice(DEVICE_TYPES[platform][0].value);
  }, [platform]);
  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    const ok = await action(() => api.createTables({ platform, count: n, deviceType: device, projectId: project || null }), { success: `Creating ${plural(n, "table")}` });
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add tables"
      description="vibeboard creates the devices, names them vibeboard-<platform>-<n>, and installs the dev build of each project on first use."
      icon="table"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon="plus" loading={busy} disabled={!valid} onClick={() => void submit()}>
            Add {valid ? plural(n, "table") : "tables"}
          </Button>
        </>
      }
    >
      <form
        className="form-stack"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="field">
          <span className="field__label" id="add-platform">
            Platform
          </span>
          <Segmented<Platform>
            label="Platform"
            value={platform}
            onChange={setPlatform}
            items={(["ios", "android", "web"] as Platform[]).map((p) => ({ id: p, label: PLATFORM_LABEL[p], icon: PLATFORM_ICON[p] }))}
          />
        </div>
        <div className="form-row">
          <TextField label="How many" type="number" min={1} max={8} inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} error={valid ? null : "1 to 8"} />
          <Select label="Device type" value={device} onChange={(e) => setDevice(e.target.value)} options={DEVICE_TYPES[platform]} />
        </div>
        <Select
          label="Pin to a project"
          hint="A pinned table only takes that project's runs. Shared tables take anyone's."
          value={project}
          onChange={(e) => setProject(e.target.value)}
          options={[{ value: "", label: "Shared (any project)" }, ...(projects ?? []).map((p) => ({ value: p.id, label: p.name }))]}
        />
      </form>
    </Dialog>
  );
}
