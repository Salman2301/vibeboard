// Home: what needs you across projects, then every project with its latest screens and counters. With no
// project yet, one next step: add a repo (or try the bundled demo). T3 pairing waits until there is a board.
import { useMemo, useState, type CSSProperties } from "react";
import type { Comment, ProjectSummary, Shot, Task } from "../../../src/shared/types";
import { Link, navigate, paths } from "../router";
import { Page } from "../shell/Page";
import { action, useAppStore, useProjects, useViewer } from "../state";
import { Badge, Button, EmptyState, ErrorState, Icon, IconButton, LogoMark, Menu, Monogram, RelativeTime, Skeleton, Tooltip, cx, plural, type IconName, type MenuItem } from "../ui";
import { api } from "../api";
import { plainText } from "../task/RichText";
import { deviceLabel, unexpectedOn } from "../board/devices";
import { keyParam } from "../board/variants";
import { thumbUrl } from "../board/shotImage";
import { PLATFORM_ICON, PLATFORM_LABEL, ProjectChip, Stat, T3ConnectCard, run, shortPath, useAllProjectData, useProjectMap, useShotLookup, type ShotInfo } from "./common";
import { SetupProposalNudges } from "../setup/OnboardingStrip";
import { openNewProject } from "./openNewProject";
import "./pages.css";

export function HomePage() {
  const viewer = useViewer();
  const owner = viewer?.role === "owner";
  const { data: projects, loading, error, reload } = useProjects();
  useAllProjectData({ tasks: true, comments: owner, boards: true });
  const hasProjects = !!projects && projects.length > 0;

  return (
    <Page
      title="Home"
      width="wide"
      actions={
        // With no project yet, the page's own call to action is the only one.
        owner &&
        hasProjects && (
          <Button variant="primary" icon="plus" onClick={() => navigate(paths.newProject())} className="home__add">
            Add project
          </Button>
        )
      }
    >
      {owner && projects && projects.length > 0 && <NeedsYou />}
      {owner && hasProjects && <T3ConnectCard />}
      {owner && projects && projects.length > 0 && <SetupProposalNudges projects={projects} />}
      {error && !projects ? (
        <ErrorState title="Couldn't load your projects" error={error} onRetry={reload} size="page" />
      ) : loading ? (
        <div className="home__grid" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className="home-card">
              <Skeleton height={300} radius={20} />
              <div className="home-card__head">
                <Skeleton width={44} height={44} radius={12} />
                <div style={{ flex: 1 }}>
                  <Skeleton width="40%" height={16} />
                  <Skeleton width="60%" height={12} style={{ marginTop: 8 }} />
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : projects && projects.length === 0 ? (
        owner ? (
          <section className="home-empty" aria-labelledby="home-empty-title">
            <LogoMark size={64} />
            <h2 id="home-empty-title" className="home-empty__title">
              Add your first project
            </h2>
            <p className="home-empty__lead">Paste a repository's URL, or point vibeboard at a folder. It finds your apps and e2e flows, runs them, and lays every screen out on a board you can comment on.</p>
            <div className="home-empty__actions">
              <Button variant="primary" size="lg" icon="plus" onClick={() => navigate(paths.newProject())} data-autofocus>
                Add your first project
              </Button>
              <TryDemoButton />
            </div>
            <ol className="home-empty__steps">
              {[
                { icon: "folder" as const, title: "Pick a repo", text: "A GitHub URL, a folder, or one of your T3 projects. Nothing is written until you confirm the config." },
                { icon: "play" as const, title: "Flows fill the board", text: "Maestro and Playwright flows run on local tables; every screenshot is a git state." },
                { icon: "comment" as const, title: "Comment, T3 changes it", text: "A pin becomes a T3 Code thread. Compare its tries, then Apply the one you like.", link: { href: "https://t3.codes", label: "What is T3 Code?" } },
              ].map((s, i) => (
                <li key={s.title} className="home-empty__step">
                  <span className="home-empty__n" aria-hidden="true">
                    {i + 1}
                  </span>
                  <Icon name={s.icon} size={18} />
                  <strong>{s.title}</strong>
                  <span>{s.text}</span>
                  {"link" in s && s.link && (
                    <a className="home-empty__link" href={s.link.href} target="_blank" rel="noreferrer">
                      {s.link.label}
                    </a>
                  )}
                </li>
              ))}
            </ol>
          </section>
        ) : (
          <EmptyState size="page" icon="board" title="No projects shared with you">
            Ask the owner for a guest link to a project.
          </EmptyState>
        )
      ) : (
        <>
          <div className="home__heading">
            <h2 className="home__h">Projects</h2>
            <span className="home__sub">{plural(projects?.length ?? 0, "project")} on this machine</span>
          </div>
          <div className="home__grid">
            {projects?.map((p) => (
              <ProjectCard key={p.id} project={p} owner={owner} />
            ))}
            {owner && (
              <Link to={paths.newProject()} className="home-add">
                <span className="home-add__icon" aria-hidden="true">
                  <Icon name="plus" size={20} />
                </span>
                <span className="home-add__title">Add a project</span>
                <span className="home-add__sub">A repo URL, a folder, or a T3 project</span>
              </Link>
            )}
          </div>
        </>
      )}
    </Page>
  );
}

/** The bundled demo app as a project: a captured board in seconds, before pointing vibeboard at a real repo. */
function TryDemoButton() {
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    const project = await action(() => api.createDemo(), { error: "Couldn't set up the demo project" });
    if (project) await openNewProject(project, { readRepo: false });
    setBusy(false);
  };
  return (
    <Button variant="secondary" size="lg" icon="play" loading={busy} onClick={() => void start()}>
      Try the demo project
    </Button>
  );
}

// ---------------------------------------------------------------- Needs you

interface NeedItem {
  id: string;
  icon: IconName;
  tone: "try" | "needs" | "pending" | "error" | "unexpected";
  kind: string;
  title: string;
  body: string;
  projectId: string;
  at: string;
  to: string;
  thumbs?: ShotInfo[];
}

function NeedsYou() {
  const tasks = useAppStore((s) => s.tasks);
  const comments = useAppStore((s) => s.comments);
  const boards = useAppStore((s) => s.boards);
  const pmap = useProjectMap();
  const shots = useShotLookup();

  const items = useMemo(() => {
    const out: NeedItem[] = [];
    const slug = (pid: string) => pmap[pid]?.slug ?? "";
    for (const t of Object.values(tasks) as Task[]) {
      if (!pmap[t.projectId]) continue;
      const last = t.iterations.at(-1);
      if (t.state === "review" && last) {
        out.push({
          id: `t-${t.id}`,
          icon: "sparkle",
          tone: "try",
          kind: last.seenAt ? "Try ready" : "New try",
          title: `Try ${last.n} of #${t.number} is ready`,
          body: t.title,
          projectId: t.projectId,
          at: last.createdAt,
          to: paths.task(slug(t.projectId), t.number),
          thumbs: Object.values(shots).filter((s) => s.taskId === t.id && s.iteration === last.n).slice(0, 3),
        });
      } else if (t.state === "needs-you") {
        out.push({
          id: `t-${t.id}`,
          icon: "bell",
          tone: "needs",
          kind: "Thread needs you",
          title: `#${t.number} is waiting on you`,
          body: t.thread?.pendingRequest?.summary ?? t.title,
          projectId: t.projectId,
          at: t.thread?.pendingRequest?.createdAt ?? t.updatedAt,
          to: paths.task(slug(t.projectId), t.number),
        });
      } else if (t.state === "push-failed") {
        out.push({
          id: `t-${t.id}`,
          icon: "warning",
          tone: "error",
          kind: "Push failed",
          title: `#${t.number} landed, push was rejected`,
          body: t.apply?.error ?? t.title,
          projectId: t.projectId,
          at: t.updatedAt,
          to: paths.task(slug(t.projectId), t.number),
        });
      }
    }
    for (const c of Object.values(comments) as Comment[]) {
      if (!pmap[c.projectId] || c.number === 0) continue;
      if (c.approval === "pending") {
        out.push({
          id: `c-${c.id}`,
          icon: "comment",
          tone: "pending",
          kind: "To approve",
          title: `${c.author.name}'s comment #${c.number}`,
          body: c.text,
          projectId: c.projectId,
          at: c.createdAt,
          to: paths.board(slug(c.projectId), { comment: c.number, screen: c.screenId }),
        });
      }
      for (const r of c.replies) {
        if (r.approval !== "pending") continue;
        out.push({
          id: `r-${r.id}`,
          icon: "comment",
          tone: "pending",
          kind: "Reply to approve",
          title: `${r.author.name} replied on #${c.number}`,
          body: r.text,
          projectId: c.projectId,
          at: r.createdAt,
          to: paths.board(slug(c.projectId), { comment: c.number, screen: c.screenId }),
        });
      }
    }
    // Screens that changed on a commit recapture with no task asking: intended, or a regression?
    for (const [key, b] of Object.entries(boards)) {
      if (key.includes("@") || !pmap[b.project.id]) continue;
      for (const scr of b.screens) {
        // Each device's current shot (each has its own versions): its card column and viewer mark it intended or send it to T3.
        const changed = ["", ...Object.keys(scr.devices ?? {})].flatMap((device): [string, Shot][] => {
          const cur = unexpectedOn(scr, device);
          return cur ? [[device, cur]] : [];
        });
        for (const [device, cur] of changed) {
          // "Settings · Tablet", "Settings · as member": a role variant reads as a role, not as a device.
          const label = device ? ` · ${deviceLabel(device)}` : "";
          out.push({
            id: `u-${b.project.id}-${scr.id}${device ? `@${device}` : ""}`,
            icon: "warning",
            tone: "unexpected",
            kind: "Unexpected change",
            title: `${scr.title}${label} changed on a commit`,
            body: `v${cur.version ?? "?"} differs from the version before it and no task asked for it. Mark it intended or send it to T3 as a regression.`,
            projectId: b.project.id,
            at: cur.createdAt,
            to: paths.board(b.project.slug, { screen: scr.id, v: cur.version ?? undefined, device: keyParam(device, scr.variants) ?? undefined }),
            thumbs: [{ id: cur.id, screenId: cur.screenId, version: cur.version, url: cur.url, width: cur.width, height: cur.height, mapHash: cur.mapHash, device: cur.device, capture: cur.capture, projectSlug: b.project.slug, title: `${scr.title}${label}` }],
          });
        }
      }
    }
    return out.sort((a, b) => (a.at < b.at ? 1 : -1));
  }, [tasks, comments, boards, pmap, shots]);

  return (
    <section className="needs" aria-labelledby="needs-title">
      <header className="needs__head">
        <h2 className="needs__title" id="needs-title">
          {items.length ? "Needs you" : "Nothing needs you"}
        </h2>
        {items.length > 0 && (
          <span className="needs__count" role="img" aria-label={plural(items.length, "thing")}>
            {items.length}
          </span>
        )}
      </header>
      {items.length === 0 ? (
        <p className="needs__empty">Tries to review, threads waiting on an answer and guest comments to approve show up here.</p>
      ) : (
        <ul className="needs__list">
          {items.map((it) => (
            <li key={it.id}>
              <Link to={it.to} className={cx("need", `need--${it.tone}`)}>
                {it.thumbs && it.thumbs.length > 0 && (
                  <span className="need__thumbs" aria-hidden="true">
                    {it.thumbs.map((s) => (
                      <img key={s.id} src={thumbUrl(s, 160, 2)} alt="" width={s.width} height={s.height} loading="lazy" decoding="async" />
                    ))}
                  </span>
                )}
                <span className="need__top">
                  <span className={cx("need__icon", `tone-${it.tone}`)} aria-hidden="true">
                    <Icon name={it.icon} size={14} stroke={2.1} />
                  </span>
                  <span className="need__kind">{it.kind}</span>
                  <RelativeTime date={it.at} className="need__time" />
                </span>
                <span className="need__title">{it.title}</span>
                <span className="need__body">{plainText(it.body)}</span>
                <span className="need__foot">
                  <ProjectChip project={pmap[it.projectId]} size={14} />
                  <Icon name="arrow-right" size={16} className="need__go" />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- project card

const STATS: { of: (p: ProjectSummary) => number; label: string; tone?: "try" | "agent" | "pending" | "error" | "unexpected"; icon?: IconName; to: (slug: string, owner: boolean) => string; ownerOnly?: boolean }[] = [
  { of: (p) => p.tasksReview, label: "to review", tone: "try", icon: "sparkle", to: (s) => paths.board(s, { panel: "tasks" }) },
  { of: (p) => p.tasksWorking, label: "working", tone: "agent", to: (s) => paths.board(s, { panel: "tasks" }) },
  { of: (p) => p.pendingApproval, label: "to approve", tone: "pending", to: (s) => paths.board(s, { panel: "comments" }), ownerOnly: true },
  { of: (p) => p.failingFlows, label: "failing", tone: "error", to: (s, owner) => (owner ? paths.projectRuns(s) : paths.board(s)) },
  { of: (p) => p.unexpectedChanges, label: "unexpected", tone: "unexpected", to: (s) => paths.board(s) },
  { of: (p) => p.runsActive, label: "running", tone: "agent", icon: "play", to: (s) => paths.projectRuns(s), ownerOnly: true },
  { of: (p) => p.openComments, label: "comments", icon: "comment", to: (s) => paths.board(s, { panel: "comments" }) },
];

function ProjectCard({ project: p, owner }: { project: ProjectSummary; owner: boolean }) {
  const board = paths.board(p.slug);
  const menu: MenuItem[] = [
    { id: "board", label: "Open board", icon: "board", onSelect: () => navigate(board) },
    { id: "runs", label: "Runs and flow health", icon: "play", onSelect: () => navigate(paths.projectRuns(p.slug)) },
    { type: "separator" },
    { id: "capture", label: "Capture every app", icon: "refresh", onSelect: () => void run(() => api.capture(p.slug), `Queued captures for ${p.name}`) },
    { id: "explore", label: "Explore with T3", icon: "compass", onSelect: () => void run(() => api.launchTask(p.slug, { kind: "explore" }), "Explore task sent to T3") },
    { type: "separator" },
    { id: "prompts", label: "Project prompts", icon: "settings", onSelect: () => navigate(paths.settings("prompts")) },
  ];
  return (
    <article className="home-card" aria-labelledby={`proj-${p.id}`} style={{ "--project": p.color } as CSSProperties}>
      <ShotStrip project={p} />
      <header className="home-card__head">
        <Link to={board} className="home-card__mono" tabIndex={-1} aria-hidden="true">
          <Monogram name={p.name} color={p.color} size={44} src={p.icon ? api.iconUrl(p.slug) : null} />
        </Link>
        <div className="home-card__id">
          <h3 className="home-card__name" id={`proj-${p.id}`}>
            <Link to={board}>{p.name}</Link>
          </h3>
          <div className="home-card__line">
            {p.branch && (
              <span className="home-card__branch" title={p.dirty ? `${p.branch} · uncommitted changes` : p.branch}>
                <Icon name="git-branch" size={13} />
                <span className="home-card__branch-name">{p.branch}</span>
                {p.dirty && <span className="home-card__dirty" aria-label="uncommitted changes" />}
              </span>
            )}
            {owner && <span className="home-card__root" title={p.root}>{shortPath(p.root)}</span>}
          </div>
        </div>
        <div className="home-card__aside">
          {owner &&
            (p.t3ProjectId ? (
              <Tooltip label="Linked to its T3 project (same workspace root)">
                <span>
                  <Badge tone="agent" icon="link">
                    T3
                  </Badge>
                </span>
              </Tooltip>
            ) : (
              <Tooltip label="No T3 project has this workspace root yet: vibeboard adds one on the first thread">
                <span>
                  <Badge tone="neutral" variant="outline">
                    Not in T3
                  </Badge>
                </span>
              </Tooltip>
            ))}
          {owner && <Menu label={`${p.name} actions`} items={menu} trigger={(t) => <IconButton {...t} icon="more" label={`${p.name} actions`} size="sm" />} />}
        </div>
      </header>

      {p.configError && (
        <Link to={paths.settings("overview")} className="home-card__config-err">
          <Icon name="warning" size={14} />
          <span>vibeboard.config.json: {p.configError}</span>
        </Link>
      )}

      {/* Only what there is something to do about; a quiet project shows no zeros. */}
      <div className="home-card__stats">
        {STATS.map(({ of, to, ownerOnly, ...stat }) => (of(p) > 0 && (owner || !ownerOnly) ? <Stat key={stat.label} n={of(p)} to={to(p.slug, owner)} {...stat} /> : null))}
        {STATS.every(({ of }) => of(p) === 0) && <span className="home-card__quiet">All quiet</span>}
      </div>

      <footer className="home-card__foot">
        <span className="home-card__apps">
          {p.apps.map((a) => (
            <span key={a.id} className="home-card__app" title={`${a.title} · ${PLATFORM_LABEL[a.platform]} · ${a.runner}`}>
              <Icon name={PLATFORM_ICON[a.platform]} size={13} />
              {a.title}
            </span>
          ))}
          <span className="home-card__count">{plural(p.screens, "screen")}</span>
        </span>
        <Link to={board} className="home-card__open">
          Open board <Icon name="arrow-right" size={14} />
        </Link>
      </footer>
    </article>
  );
}

function ShotStrip({ project: p }: { project: ProjectSummary }) {
  if (p.latestShots.length === 0)
    return (
      <div className="home-strip home-strip--empty">
        <Icon name="image" size={18} />
        <span>No screens yet. Run the flows to fill the board.</span>
      </div>
    );
  return (
    <ul className="home-strip" aria-label={`Latest screens of ${p.name}`}>
      {p.latestShots.slice(0, 4).map((s) => {
        const wide = s.width > s.height;
        return (
          <li key={s.id} className={cx("home-strip__item", wide && "is-wide")}>
            <Link to={paths.board(p.slug, { screen: s.screenId })} className="home-strip__link" title={s.screenId}>
              <img src={thumbUrl(s, wide ? 420 : 180, 2)} alt={s.screenId} width={s.width} height={s.height} loading="lazy" decoding="async" />
              {s.version !== null && s.version > 1 && <span className="home-strip__v">v{s.version}</span>}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
