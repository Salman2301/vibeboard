// Runs: active and queued runs live, the history, a run drawer with the log and its shots,
// and flow health per project (pass rate, flaky, failures, quarantine, Fix with T3).
import { useEffect, useMemo, useRef, useState } from "react";
import type { Flow, Run, Table, Task } from "../../../src/shared/types";
import { warmLabel } from "../../../src/shared/station";
import { ACTIVE_RUN_STATUSES } from "../../../src/shared/types";
import { api } from "../api";
import { Link, navigate, paths } from "../router";
import { Page, PageSection } from "../shell/Page";
import { action, useAppStore, useProjects, useRuns, useTables } from "../state";
import { deviceLabel, screenOn } from "../board/devices";
import { thumbUrl } from "../board/shotImage";
import { tableWord } from "../board/openScreen";
import {
  Badge,
  Button,
  Callout,
  CopyButton,
  Elapsed,
  EmptyState,
  ErrorState,
  Icon,
  IconButton,
  ProgressBar,
  RelativeTime,
  RunStatusChip,
  Segmented,
  Sheet,
  Skeleton,
  Switch,
  Tooltip,
  cx,
  formatDuration,
  plural,
  shortSha,
  useIsPhone,
} from "../ui";
import { Meta, ProjectChip, run as mutate, shortPath, useAllProjectData, useProjectMap, useShotLookup, type ShotInfo } from "./common";
import "./pages.css";

const TRIGGER_LABEL: Record<Run["trigger"], string> = {
  explore: "Capture all",
  commit: "Commit",
  manual: "Manual",
  uncommitted: "Uncommitted",
  task: "Task capture",
  "turn-end": "End of turn",
  verify: "Verify apply",
  confirm: "Confirm apply",
  "new-flow": "New flow",
  "fix-flow": "Fix flow",
  mcp: "MCP",
  regression: "Regression",
  page: "Page capture",
  open: "Open session",
  edit: "Saved file",
  warm: "Warm-up",
};

const isActive = (r: Run) => ACTIVE_RUN_STATUSES.includes(r.status);

function flowName(flows: Record<string, Flow>, id: string | null | undefined): string {
  if (!id) return "—";
  return flows[id]?.name ?? id.split("/").pop()?.replace(/\.(ya?ml|spec\.ts|ts)$/, "") ?? id;
}

function runTitle(flows: Record<string, Flow>, r: Run): string {
  const first = flowName(flows, r.progress.flowId ?? r.flowIds[0]);
  return r.flowIds.length > 1 ? `${first} +${r.flowIds.length - 1}` : first;
}

/** A warm-up's run: "Warm-up · Dashboard as Admin" (the screen and role it held, from the run or its table), else the flow it replays. */
function warmTitle(r: Run, tables: readonly Table[], fallback: string): string {
  const warm = r.warm ?? tables.find((t) => t.warm?.runId === r.id)?.warm;
  return `Warm-up · ${warm ? warmLabel({ title: warm.screenTitle, roleTitle: warm.roleTitle }) : fallback}`;
}

/** All flows of the shown projects, by id. */
function useFlowIndex(slugs: string[]): { flows: Record<string, Flow>; byProject: Record<string, Flow[] | null> } {
  const [byProject, setByProject] = useState<Record<string, Flow[] | null>>({});
  const boardsAt = useAppStore((s) => slugs.map((sl) => s.loads[`board:${sl}`]?.at ?? 0).join(","));
  const key = slugs.join(",");
  useEffect(() => {
    let live = true;
    for (const slug of key ? key.split(",") : []) {
      api
        .flows(slug)
        .then((f) => live && setByProject((m) => ({ ...m, [slug]: f })))
        .catch(() => live && setByProject((m) => ({ ...m, [slug]: m[slug] ?? [] })));
    }
    return () => {
      live = false;
    };
  }, [key, boardsAt]);
  const flows = useMemo(() => Object.fromEntries(Object.values(byProject).flatMap((l) => (l ?? []).map((f) => [f.id, f]))), [byProject]);
  return { flows, byProject };
}

/** projectId:flowId → current shots of the screens the flow reaches (board order, each screen's devices together), from the loaded boards. */
function useFlowScreens(): Record<string, ShotInfo[]> {
  const boards = useAppStore((s) => s.boards);
  return useMemo(() => {
    const out: Record<string, ShotInfo[]> = {};
    for (const [key, b] of Object.entries(boards)) {
      if (key.includes("@")) continue;
      for (const s of b.screens) {
        for (const device of ["", ...Object.keys(s.devices ?? {})]) {
          const c = screenOn(s, device)?.current;
          if (!c) continue;
          const title = device ? `${s.title} · ${deviceLabel(device)}` : s.title;
          (out[`${b.project.id}:${s.flowId}`] ??= []).push({ id: c.id, screenId: c.screenId, version: c.version, url: c.url, width: c.width, height: c.height, mapHash: c.mapHash, device: c.device, capture: c.capture, projectSlug: b.project.slug, title });
        }
      }
    }
    return out;
  }, [boards]);
}

/** The run's own shots when the board still has them; otherwise (finished, clean runs) the current shots of its flows' screens. */
function runShotsOf(r: Run, shots: Record<string, ShotInfo>, flowScreens: Record<string, ShotInfo[]>): { list: ShotInfo[]; own: boolean } {
  const own = r.shotIds.map((id) => shots[id]).filter((x): x is ShotInfo => !!x);
  if (own.length || r.tainted || r.status !== "passed") return { list: own, own: true };
  return { list: r.flowIds.flatMap((f) => flowScreens[`${r.projectId}:${f}`] ?? []), own: false };
}

export function RunsPage(props: { project?: string }) {
  const slug = props.project ?? null;
  const phone = useIsPhone();
  const { data: projects } = useProjects();
  const pmap = useProjectMap();
  const runs = useRuns(slug);
  const tables = useTables().data;
  const tasks = useAppStore((s) => s.tasks);
  const slugs = useMemo(() => (slug ? [slug] : (projects ?? []).map((p) => p.slug)), [slug, projects]);
  useAllProjectData({ tasks: true, boards: true });
  const { flows, byProject } = useFlowIndex(slugs);
  const shots = useShotLookup();
  const flowScreens = useFlowScreens();
  const [openId, setOpenId] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "passed" | "failed">("all");
  const [limit, setLimit] = useState(25);

  const all = runs.data ?? [];
  // Warm-ups' devices held at a warm screen show last and are not counted: they are not work going on.
  const rank = (r: Run) => (r.trigger === "warm" ? 2 : r.status === "queued" ? 1 : 0);
  const active = all.filter(isActive).sort((a, b) => rank(a) - rank(b) || (a.queuedAt < b.queuedAt ? -1 : 1));
  const working = active.filter((r) => r.trigger !== "warm").length;
  const history = all.filter((r) => !isActive(r)).filter((r) => filter === "all" || (filter === "passed" ? r.status === "passed" : r.status !== "passed"));
  const tableName = (id: string | null) => tables?.tables.find((t) => t.id === id)?.name ?? null;
  const titleOf = (r: Run) => (r.trigger === "warm" ? warmTitle(r, tables?.tables ?? [], runTitle(flows, r)) : runTitle(flows, r));
  const taskOf = (r: Run): Task | null => (r.taskId ? (tasks[r.taskId] ?? null) : null);
  const openRun = all.find((r) => r.id === openId) ?? null;
  const project = slug ? (projects?.find((p) => p.slug === slug) ?? null) : null;

  return (
    <Page
      title="Runs"
      project={slug}
      width="wide"
      actions={
        slug && (
          <Button icon="refresh" onClick={() => void mutate(() => api.capture(slug), "Capture queued")} aria-label="Capture every flow">
            {phone ? "Capture" : "Capture all"}
          </Button>
        )
      }
    >
      {runs.status === "error" && !runs.data ? (
        <ErrorState size="page" title="Couldn't load runs" error={runs.error} onRetry={runs.reload} />
      ) : (
        <>
          <PageSection
            id="active"
            title={
              <span className="runs__title">
                Active and queued {working > 0 && <Badge tone="agent">{working}</Badge>}
              </span>
            }
            description="Thread captures run first, then manual runs, then automatic ones."
          >
            {runs.loading ? (
              <div className="runs__active">
                <Skeleton height={96} radius={14} />
                <Skeleton height={96} radius={14} />
              </div>
            ) : active.length === 0 ? (
              <div className="runs__idle">
                <Icon name="check-circle" size={18} />
                <span>Nothing running. Captures start on commits, from threads, or with Capture.</span>
              </div>
            ) : (
              <ul className="runs__active">
                {active.map((r, i) => (
                  <ActiveRun key={r.id} r={r} title={titleOf(r)} queuePos={r.status === "queued" ? active.filter((x) => x.status === "queued").indexOf(r) + 1 : 0} table={tableName(r.tableId)} task={taskOf(r)} project={slug ? null : pmap[r.projectId]} onOpen={() => setOpenId(r.id)} index={i} />
                ))}
              </ul>
            )}
          </PageSection>

          <PageSection
            id="history"
            title="History"
            actions={<Segmented size="sm" label="Filter runs" value={filter} onChange={setFilter} items={[{ id: "all", label: "All" }, { id: "passed", label: "Passed" }, { id: "failed", label: "Not passed" }]} />}
          >
            {runs.loading ? (
              <Skeleton height={280} radius={14} />
            ) : history.length === 0 ? (
              <EmptyState icon="history" title={filter === "all" ? "No finished runs yet" : "No runs match"} size="compact" />
            ) : phone ? (
              <ul className="runs__cards">
                {history.slice(0, limit).map((r) => (
                  <li key={r.id}>
                    <button type="button" className="runs__card" onClick={() => setOpenId(r.id)}>
                      <span className="runs__card-top">
                        <RunStatusChip status={r.status} />
                        <span className="runs__card-title">{titleOf(r)}</span>
                      </span>
                      <span className="runs__card-meta">
                        {TRIGGER_LABEL[r.trigger]} · {r.startedAt && r.finishedAt ? formatDuration(+new Date(r.finishedAt) - +new Date(r.startedAt)) : "—"} · <RelativeTime date={r.finishedAt ?? r.queuedAt} />
                        {r.newVersions > 0 && ` · ${plural(r.newVersions, "new version")}`}
                      </span>
                      {r.failure && <span className="runs__card-fail">Failed at step {r.failure.stepIndex}: {r.failure.step}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="dtable-wrap">
                <table className="dtable runs__table">
                  <thead>
                    <tr>
                      <th>Status</th>
                      <th>Flows</th>
                      <th>Trigger</th>
                      <th className="num">Duration</th>
                      <th className="num">New</th>
                      <th>Screens</th>
                      <th>Failure</th>
                      <th>Finished</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.slice(0, limit).map((r) => {
                      const rs = runShotsOf(r, shots, flowScreens);
                      const runShots = rs.list;
                      const extra = Math.max(r.shotIds.length, runShots.length) - Math.min(4, runShots.length);
                      return (
                        <tr
                          key={r.id}
                          className={cx("is-clickable", openId === r.id && "is-selected")}
                          onClick={() => setOpenId(r.id)}
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setOpenId(r.id);
                            }
                          }}
                          aria-label={`Run ${titleOf(r)}, ${r.status}`}
                        >
                          <td>
                            <span className="runs__status">
                              <RunStatusChip status={r.status} />
                              {r.tainted && (
                                <Tooltip label="Files changed during the run: its shots are kept for viewing only">
                                  <span tabIndex={0}>
                                    <Badge tone="uncommitted" className="badge--dashed">Tainted</Badge>
                                  </span>
                                </Tooltip>
                              )}
                              {r.attempt > 1 && <Badge tone="neutral">retry {r.attempt - 1}</Badge>}
                            </span>
                          </td>
                          <td>
                            <div className="dtable__main">{titleOf(r)}</div>
                            <div className="dtable__sub">
                              {!slug && pmap[r.projectId] && <>{pmap[r.projectId].name} · </>}
                              {r.app}
                              {r.git?.branch && <> · <span className="mono">{r.git.branch}</span></>}
                              {r.git?.dirty && <> · uncommitted</>}
                            </div>
                          </td>
                          <td>
                            <span className="nowrap">{TRIGGER_LABEL[r.trigger]}</span>
                            {r.taskId && taskOf(r) && <div className="dtable__sub">task #{taskOf(r)!.number}</div>}
                          </td>
                          <td className="num nowrap">{r.startedAt && r.finishedAt ? formatDuration(+new Date(r.finishedAt) - +new Date(r.startedAt)) : "—"}</td>
                          <td className="num">{r.newVersions > 0 ? <Badge tone="fresh">+{r.newVersions}</Badge> : <span className="muted">0</span>}</td>
                          <td>
                            <span className="runs__thumbs" title={rs.own ? undefined : "Current shots of the screens this run's flows reach"}>
                              {runShots.slice(0, 4).map((s) => (
                                <img key={s.id} src={thumbUrl(s, 64, 2)} alt={s.title} title={rs.own ? s.title : undefined} loading="lazy" />
                              ))}
                              {extra > 0 && <span className="runs__more">+{extra}</span>}
                              {runShots.length === 0 && r.shotIds.length === 0 && <span className="muted">—</span>}
                            </span>
                          </td>
                          <td className="runs__failure-cell">
                            {r.failure ? (
                              <span className="runs__failure">
                                {r.failure.imageUrl && <img src={r.failure.imageUrl} alt="" loading="lazy" />}
                                <span>
                                  Step {r.failure.stepIndex}: {r.failure.step}
                                </span>
                              </span>
                            ) : r.error ? (
                              <span className="runs__err">{r.error}</span>
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                          <td className="nowrap muted">
                            <RelativeTime date={r.finishedAt ?? r.queuedAt} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {history.length > limit && (
              <div className="runs__more-row">
                <Button variant="ghost" onClick={() => setLimit((l) => l + 25)}>
                  Show {Math.min(25, history.length - limit)} more
                </Button>
              </div>
            )}
          </PageSection>

          <PageSection id="health" title="Flow health" description="Pass rate over the last 10 runs. Quarantined flows still run but never fail a capture or block an apply.">
            {slugs.map((s) => (
              <FlowHealth key={s} slug={s} flows={byProject[s] ?? null} runs={all} showProject={!slug} projectName={projects?.find((p) => p.slug === s)?.name ?? s} />
            ))}
            {slugs.length === 0 && <EmptyState icon="flag" title="No projects yet" size="compact" />}
          </PageSection>
        </>
      )}

      <RunDrawer run={openRun} title={openRun ? titleOf(openRun) : ""} flows={flows} table={openRun ? tableName(openRun.tableId) : null} task={openRun ? taskOf(openRun) : null} projectSlug={openRun ? (pmap[openRun.projectId]?.slug ?? project?.slug ?? null) : null} onClose={() => setOpenId(null)} />
    </Page>
  );
}

// ---------------------------------------------------------------- active run

function ActiveRun({ r, title, queuePos, table, task, project, onOpen, index }: { r: Run; title: string; queuePos: number; table: string | null; task: Task | null; project: { name: string; color: string; slug: string } | null; onOpen: () => void; index: number }) {
  const [cancelling, setCancelling] = useState(false);
  const p = r.progress;
  const held = r.trigger === "warm" && r.status === "running" && r.interactive;
  const value = r.status === "running" && p.stepCount ? (p.flowIndex + p.stepIndex / p.stepCount) / Math.max(1, p.flowCount) : r.status === "queued" ? 0 : null;
  return (
    <li className={cx("arun", r.status === "queued" && "arun--queued")} style={{ animationDelay: `${index * 30}ms` }}>
      <button type="button" className="arun__main" onClick={onOpen} aria-label={`Open run ${title}`}>
        <span className="arun__top">
          <RunStatusChip status={r.status} />
          <span className="arun__title">{title}</span>
          {project && <ProjectChip project={project} />}
        </span>
        <span className="arun__step">
          {held ? (
            <>{r.platform === "web" ? "Held at the screen, headless" : `Held at the screen on the ${tableWord(r.platform)}`} · any run takes the table at once</>
          ) : r.status === "queued" ? (
            <>Waiting for a free {r.platform === "web" ? "browser slot" : tableWord(r.platform)} · #{queuePos} in the queue</>
          ) : r.status === "running" && p.step ? (
            <>
              {p.flowCount > 1 && <>Flow {p.flowIndex + 1} of {p.flowCount} · </>}
              Step {p.stepIndex}
              {p.stepCount ? ` of ${p.stepCount}` : ""} · <span className="mono">{p.step}</span>
            </>
          ) : r.status === "preparing" ? (
            "Starting the dev server and the device…"
          ) : (
            "Taking a table…"
          )}
        </span>
        {!held && <ProgressBar value={value} tone={r.priority === "task" ? "try" : "agent"} size="sm" label={`${title} progress`} />}
        <span className="arun__meta">
          <span>
            <Icon name={r.platform === "web" ? "monitor" : "phone"} size={12} /> {table ?? "no table yet"}
          </span>
          <span>{TRIGGER_LABEL[r.trigger]}</span>
          <Badge tone={r.priority === "task" ? "try" : r.priority === "manual" ? "agent" : "neutral"} size="sm">
            {r.priority} priority
          </Badge>
          <span>
            {task ? (
              <>asked by task #{task.number}</>
            ) : (
              <>asked by {r.requestedBy.kind === "owner" ? "you" : r.requestedBy.name}</>
            )}
          </span>
        </span>
      </button>
      <span className="arun__aside">
        <Elapsed since={r.startedAt ?? r.queuedAt} className="arun__elapsed" />
        <IconButton
          icon="x"
          label={`Cancel ${title}`}
          size="sm"
          variant="secondary"
          loading={cancelling}
          onClick={async () => {
            setCancelling(true);
            await action(() => api.cancelRun(r.id), { success: "Run cancelled" });
            setCancelling(false);
          }}
        />
      </span>
    </li>
  );
}

// ---------------------------------------------------------------- run drawer

function RunDrawer({ run, title, flows, table, task, projectSlug, onClose }: { run: Run | null; title: string; flows: Record<string, Flow>; table: string | null; task: Task | null; projectSlug: string | null; onClose: () => void }) {
  const shots = useShotLookup();
  const flowScreens = useFlowScreens();
  const [kept, setKept] = useState<Run | null>(run);
  if (run && run !== kept) setKept(run);
  const r = run ?? kept;
  const active = r ? isActive(r) : false;
  const rs = r ? runShotsOf(r, shots, flowScreens) : { list: [], own: true };
  const runShots = rs.list;
  return (
    <Sheet
      open={!!run}
      onClose={onClose}
      width={640}
      height="full"
      title={title || "Run"}
      subtitle={r ? `${TRIGGER_LABEL[r.trigger]} · ${r.app} · ${r.id}` : undefined}
      className="run-drawer"
      headerActions={r && active ? <Button size="sm" variant="danger" icon="x" onClick={() => void mutate(() => api.cancelRun(r.id), "Run cancelled")}>Cancel</Button> : r && projectSlug ? <Button size="sm" icon="refresh" onClick={() => void mutate(() => api.capture(projectSlug, { app: r.app, flowIds: r.flowIds }), "Re-run queued")}>Re-run</Button> : null}
    >
      {r && (
        <div className="run-d">
          <div className="run-d__status">
            <RunStatusChip status={r.status} size="md" />
            {active && r.progress.step && (
              <span className="run-d__step">
                Step {r.progress.stepIndex}
                {r.progress.stepCount ? ` of ${r.progress.stepCount}` : ""} · <span className="mono">{r.progress.step}</span>
              </span>
            )}
            <span className="run-d__elapsed">
              <Elapsed since={r.startedAt ?? r.queuedAt} until={r.finishedAt} />
            </span>
          </div>
          {active && <ProgressBar value={r.progress.stepCount ? r.progress.stepIndex / r.progress.stepCount : null} size="sm" label="Run progress" />}

          {r.tainted && (
            <Callout tone="warning" title="Tainted run">
              Files or the dev server changed while it ran, so its shots are kept for viewing but never become versions or tries.
            </Callout>
          )}
          {r.failure && (
            <div className="run-d__failure">
              {r.failure.imageUrl && <img src={r.failure.imageUrl} alt="Failure screenshot" />}
              <div>
                <div className="run-d__failure-title">
                  Failed at step {r.failure.stepIndex} in {flowName(flows, r.failure.flowId)}
                </div>
                <div className="mono run-d__failure-step">{r.failure.step}</div>
                {r.error && <p className="run-d__failure-msg">{r.error}</p>}
              </div>
            </div>
          )}
          {!r.failure && r.error && (
            <Callout tone="error" title="Error">
              {r.error}
            </Callout>
          )}
          {r.retryReasons.length > 0 && (
            <Callout tone="info" icon="refresh" title={`Retried ${plural(r.retryReasons.length, "time")}`}>
              <ul className="run-d__reasons">
                {r.retryReasons.map((x, i) => (
                  <li key={i}>{x}</li>
                ))}
              </ul>
            </Callout>
          )}

          <Meta
            items={[
              ["Flows", <ul className="run-d__flows">{r.flowIds.map((f) => <li key={f}><span>{flowName(flows, f)}</span> {flows[f]?.path && projectSlug ? <Link className="mono" to={paths.board(projectSlug, { code: flows[f]!.path })} title={`Open ${flows[f]!.path} in the code viewer`}>{flows[f]!.path}</Link> : <span className="mono muted">{f}</span>}</li>)}</ul>],
              ["Table", table ?? "—"],
              ["Checkout", <span className="mono" title={r.checkout}>{shortPath(r.checkout, 3)}</span>],
              ["Git", r.git ? <span className="mono">{r.git.branch ?? "detached"} @ {shortSha(r.git.head)}{r.git.dirty ? " + uncommitted" : ""}</span> : "—"],
              ["Priority", r.priority],
              ["Asked by", task && projectSlug ? <Link to={paths.task(projectSlug, task.number)}>Thread #{task.number} · {task.title}</Link> : r.requestedBy.kind === "owner" ? "You" : r.requestedBy.name],
              ["Queued", <RelativeTime date={r.queuedAt} />],
              ["Finished", r.finishedAt ? <RelativeTime date={r.finishedAt} /> : null],
              ["New versions", r.newVersions ? String(r.newVersions) : null],
            ]}
          />

          <section className="run-d__section" aria-labelledby="run-log-title">
            <h3 id="run-log-title" className="run-d__h">
              Log {active && <Badge tone="agent" dot="live">live</Badge>}
            </h3>
            <LogView run={r} active={active} />
          </section>

          <section className="run-d__section" aria-labelledby="run-shots-title">
            <h3 id="run-shots-title" className="run-d__h">
              {rs.own ? "Shots" : "Screens"} <span className="muted">{rs.own ? r.shotIds.length : runShots.length}</span>
            </h3>
            {!rs.own && <p className="muted run-d__none">This run's own shots are no longer on the board; these are the current shots of the screens its flows reach.</p>}
            {r.shotIds.length === 0 && runShots.length === 0 ? (
              <p className="muted run-d__none">{active ? "Shots appear as the flows reach their screens." : "This run took no screenshots."}</p>
            ) : (
              <ul className="run-d__shots">
                {runShots.map((s) => (
                  <li key={s.id}>
                    <Link to={paths.board(s.projectSlug, s.device && s.version ? { screen: s.screenId, v: s.version, device: s.device } : { screen: s.screenId })} className="run-d__shot" title={s.title}>
                      <img src={thumbUrl(s, 200, 2)} alt={s.title} loading="lazy" />
                      <span>{s.title}</span>
                    </Link>
                  </li>
                ))}
                {rs.own && r.shotIds.length > runShots.length && <li className="run-d__shot-more">+{r.shotIds.length - runShots.length} older shots no longer on the board</li>}
              </ul>
            )}
          </section>
        </div>
      )}
    </Sheet>
  );
}

function LogView({ run, active }: { run: Run; active: boolean }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const ref = useRef<HTMLPreElement>(null);
  const url = api.runLogUrl(run.id);
  const tailKey = run.logTail.length;
  useEffect(() => {
    let live = true;
    const load = () =>
      fetch(url)
        .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`Log unavailable (${res.status})`))))
        .then((t) => live && (setText(t), setError(null)))
        .catch((e: Error) => live && setError(e.message));
    void load();
    const id = active ? setInterval(load, 2000) : null;
    return () => {
      live = false;
      if (id) clearInterval(id);
    };
    // url changes with the content; re-fetch on new tail lines too
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.id, active, tailKey]);
  useEffect(() => {
    if (follow && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text, follow]);
  const lines = (text ?? run.logTail.join("\n")).split("\n");
  return (
    <div className="log">
      <div className="log__bar">
        <Switch size="sm" checked={follow} onChange={setFollow} label="Follow" />
        <span className="log__spacer" />
        <CopyButton text={lines.join("\n")} label="Copy log" />
        <a className="btn btn--ghost btn--sm" href={url} target="_blank" rel="noreferrer noopener">
          <span className="btn__label">Raw</span>
          <Icon name="arrow-up-right" size={13} className="btn__icon" />
        </a>
      </div>
      {error && !text ? (
        <p className="log__err">{error}</p>
      ) : (
        <pre className="log__pre" ref={ref} tabIndex={0} aria-label="Run log">
          {lines.map((l, i) => (
            <span key={i} className={cx("log__line", /✗|error|fail/i.test(l) && "is-err", /^#/.test(l) && "is-meta", /✓/.test(l) && "is-ok")}>
              <span className="log__n" aria-hidden="true">
                {i + 1}
              </span>
              {l || " "}
            </span>
          ))}
        </pre>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- flow health

function FlowHealth({ slug, flows, runs, showProject, projectName }: { slug: string; flows: Flow[] | null; runs: Run[]; showProject: boolean; projectName: string }) {
  const [local, setLocal] = useState<Record<string, boolean>>({});
  const list = (flows ?? []).filter((f) => !f.removedAt).sort((a, b) => a.app.localeCompare(b.app) || a.order - b.order);
  return (
    <div className="health">
      {showProject && <h4 className="health__project">{projectName}</h4>}
      {flows === null ? (
        <Skeleton height={160} radius={14} />
      ) : list.length === 0 ? (
        <EmptyState icon="flag" title="No flows" size="compact">
          Add e2e flows to this project's flows directory, or launch a New flow task.
        </EmptyState>
      ) : (
        <div className="dtable-wrap">
          <table className="dtable health__table">
            <colgroup>
              <col className="health__c-flow" />
              <col className="health__c-spark" />
              <col className="health__c-rate" />
              <col className="health__c-last" />
              <col />
              <col className="health__c-q" />
              <col className="health__c-act" />
            </colgroup>
            <thead>
              <tr>
                <th>Flow</th>
                <th>Last 10 runs</th>
                <th className="num">Pass rate</th>
                <th>Last run</th>
                <th>Problems</th>
                <th>Quarantine</th>
                <th className="dtable__actions">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.map((f) => {
                const h = f.health;
                // Warm-ups and open sessions only hold a screen: the daemon keeps no health for them, and neither does this.
                const done = runs.filter((r) => r.projectId === f.projectId && r.flowIds.includes(f.id) && !isActive(r) && r.trigger !== "warm" && r.trigger !== "open");
                const recent = done.slice(0, 10).reverse();
                // The loaded history can be newer than the stored health (live runs).
                const newest = done[0];
                const newestAt = newest ? (newest.finishedAt ?? newest.queuedAt) : null;
                const last = newest && newestAt && (!h.lastRunAt || newestAt > h.lastRunAt) ? { status: newest.status, at: newestAt } : { status: h.lastStatus, at: h.lastRunAt };
                const quarantined = local[f.id] ?? f.quarantined;
                const failing = last.status === "failed" || h.consecutiveFailures > 0;
                return (
                  <tr key={f.id} className={cx(quarantined && "is-muted")}>
                    <td>
                      <div className="dtable__main">
                        {f.name} {f.proposedBy && <Badge tone="agent" icon="sparkle">Proposed</Badge>}
                      </div>
                      <div className="dtable__sub mono"><Link to={paths.board(slug, { code: f.path })} title={`Open ${f.path} in the code viewer`}>{f.path}</Link></div>
                    </td>
                    <td>
                      <Spark runs={recent} />
                    </td>
                    <td className="num">{h.passRate === null ? <span className="muted">—</span> : <span className={cx(h.passRate < 0.7 && "health__low")}>{Math.round(h.passRate * 100)}%</span>}</td>
                    <td className="nowrap">{last.status ? <><RunStatusChip status={last.status} /> <RelativeTime date={last.at} className="muted health__when" /></> : <span className="muted">Never ran</span>}</td>
                    <td>
                      <span className="health__problems">
                        {h.needsSignIn && (
                          <Badge tone="needs" icon="users" title={h.needsSignIn.message}>
                            Needs sign-in · {h.needsSignIn.roles.join(", ")}
                          </Badge>
                        )}
                        {h.flaky && <Badge tone="stale" icon="zap">Flaky</Badge>}
                        {h.consecutiveFailures > 0 && <Badge tone="error">{plural(h.consecutiveFailures, "failure")} in a row</Badge>}
                        {h.failure && (
                          <span className="health__fail" title={h.failure.message}>
                            Step {h.failure.stepIndex}
                            {h.failure.stepCount ? ` of ${h.failure.stepCount}` : ""}: {h.failure.step}
                            {h.failure.since && <> · since <span className="mono">{shortSha(h.failure.since)}</span></>}
                          </span>
                        )}
                        {!h.flaky && !failing && !h.needsSignIn && <span className="muted">—</span>}
                      </span>
                    </td>
                    <td>
                      <Switch
                        size="sm"
                        hideLabel
                        label={`Quarantine ${f.name}`}
                        checked={quarantined}
                        onChange={async (v) => {
                          setLocal((m) => ({ ...m, [f.id]: v }));
                          const ok = await action(() => api.updateFlow(slug, f.id, { quarantined: v }), { success: v ? `${f.name} quarantined` : `${f.name} back in` });
                          if (ok === null) setLocal((m) => ({ ...m, [f.id]: !v }));
                        }}
                      />
                    </td>
                    <td className="dtable__actions">
                      {(failing || h.flaky) && (
                        <Button
                          size="sm"
                          icon="wand"
                          onClick={async () => {
                            const t = await action(() => api.launchTask(slug, { kind: "fix-flow", flowId: f.id }), { success: `Fix task sent to T3` });
                            if (t) navigate(paths.task(slug, t.number));
                          }}
                        >
                          Fix with T3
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
    </div>
  );
}

/** Pass/fail bars of the last 10 finished runs (oldest → newest); empty slots when there are fewer. */
function Spark({ runs }: { runs: Run[] }) {
  if (runs.length === 0) return <span className="muted">No runs yet</span>;
  const bars = runs.map((r) => (r.status === "passed" ? "passed" : r.status === "failed" ? "failed" : "cancelled"));
  const passed = bars.filter((b) => b === "passed").length;
  return (
    <span className="spark" role="img" aria-label={`${passed} of the last ${plural(bars.length, "run")} passed`}>
      {Array.from({ length: 10 - bars.length }, (_, i) => (
        <span key={`e${i}`} className="spark__bar spark__bar--empty" />
      ))}
      {bars.map((b, i) => (
        <span key={i} className={cx("spark__bar", `spark__bar--${b}`)} title={b} />
      ))}
    </span>
  );
}
