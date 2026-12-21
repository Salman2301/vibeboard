// The project nav: the pages of a project and its owner pages. On desktop a collapsible column
// between the rail and the page (AppLayout renders it on project routes); on phones a sheet opened
// from the page title or the Pages tab.
//   DESIGN         the design canvas (frame count)
//   EXPLORE        one page per environment branch, the base page first (screens captured · frontier)
//   THREADS & PRS  work pages; finished ones fold into "Done"
//   footer         Setup · Sign-ins · Runs · Memory · T3 status (owner) — guests see the pages only
// On desktop the active page's row folds out the sections of its board (navSections.ts): jump to one,
// or show the apps hidden on the page again.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Page, ProjectSetup, Task } from "../../../src/shared/types";
import { api } from "../api";
import { Link, paths, routeShowsPage, usePathname, useRoute } from "../router";
import { action, useActiveRuns, useAppStore, usePages, useProject, useSetup, useTasks, useViewer } from "../state";
import { Badge, Count, Icon, IconButton, Menu, ResizeHandle, Sheet, Skeleton, Tooltip, cx, plural, taskStateMeta, type IconName } from "../ui";
import { useBoardUi } from "../board/boardStore";
import { useDesignFrameCount } from "../design/sync";
import { openT3Settings, useT3Status } from "./GlobalCluster";
import { PLATFORM_ICON, navPageKey, useNavSections, type HiddenApps } from "./navSections";
import { NAV_SHORTCUT, openNewPage, setMemoryOpen, setNavOverlay, setNavPinned, setNavSheet, useShell } from "./shellStore";
import { useProjectMenuItems } from "./TopBar";

/**
 * Desktop: the nav column of a project route, or (overlay) the same nav floating over the page.
 * The project name is the project switcher, the only one on a project page.
 */
export function ProjectNav({ slug, overlay, headerExtra }: { slug: string; overlay?: boolean; /** Mounted in the header before the pin button (the local stack chip). */ headerExtra?: ReactNode }) {
  const { data: project } = useProject(slug);
  const items = useProjectMenuItems(slug);
  const floats = useShell((s) => s.navFloats);
  return (
    <nav className={cx("pnav on-ink", overlay && "pnav--overlay")} aria-label="Pages">
      <header className="pnav__head">
        <Menu
          label="Switch project"
          placement="bottom-start"
          width={260}
          items={items}
          trigger={(p, { open }) => (
            <button {...p} type="button" className={cx("pnav__project", open && "is-pressed")} aria-label={`Switch project: ${project?.name ?? slug}`}>
              <span className="pnav__name-row">
                <span className="pnav__name">{project?.name ?? slug}</span>
                <Icon name="chevrons-up-down" size={13} className="pnav__chev" />
              </span>
              {project?.branch && (
                <span className="pnav__branch">
                  <Icon name="git-branch" size={12} />
                  <span className="mono">{project.branch}</span>
                  {project.dirty && <span className="pnav__dirty" title="Uncommitted changes in the main checkout" />}
                </span>
              )}
            </button>
          )}
        />
        {headerExtra}
        {overlay ? (
          floats ? (
            <IconButton icon="sidebar" label="Hide pages" shortcut={NAV_SHORTCUT} size="sm" onClick={() => setNavOverlay(false)} />
          ) : (
            <IconButton icon="sidebar" label="Pin the pages" size="sm" onClick={() => setNavPinned(true)} />
          )
        ) : (
          <IconButton icon="sidebar" label="Hide pages" shortcut={NAV_SHORTCUT} size="sm" onClick={() => setNavPinned(false)} />
        )}
      </header>
      <ProjectNavBody slug={slug} column />
      {!overlay && <ResizeHandle target="nav" side="right" />}
    </nav>
  );
}

/** Phones: the project nav as a sheet, with the project switcher in its header. */
export function ProjectNavSheet({ slug }: { slug: string }) {
  const open = useShell((s) => s.navSheet);
  const pathname = usePathname();
  const { data: project } = useProject(slug);
  const items = useProjectMenuItems(slug);
  // Any navigation (a page, the footer, the browser's back) closes it.
  useEffect(() => setNavSheet(false), [pathname]);
  return (
    <Sheet
      open={open}
      onClose={() => setNavSheet(false)}
      title={project?.name ?? slug}
      subtitle={project?.branch ?? undefined}
      height="half"
      headerActions={<Menu label="Switch project" items={items} trigger={(p) => <IconButton {...p} icon="chevrons-up-down" label="Switch project" size="sm" />} />}
    >
      <ProjectNavBody slug={slug} />
    </Sheet>
  );
}

const byOrder = (a: Page, b: Page) => Number(b.base) - Number(a.base) || a.order - b.order || a.createdAt.localeCompare(b.createdAt);
// Work pages: newest first, and stable (a page that changes doesn't jump).
const newestFirst = (a: Page, b: Page) => b.createdAt.localeCompare(a.createdAt);

/** A page row whose board is on screen: its sections show under it while open (the caret folds them). */
interface Tree {
  open: boolean;
  onToggle: () => void;
}

/** column: the desktop nav. The phone sheet leaves out the section tree and the T3 row (the board and the top bar have them). */
function ProjectNavBody({ slug, column }: { slug: string; column?: boolean }) {
  const route = useRoute();
  const owner = useViewer()?.role === "owner";
  const { data: project } = useProject(slug);
  const pages = usePages(slug);
  // Owner: the status of each work page comes from its newest task.
  useTasks(owner ? slug : null);
  const tasks = useAppStore((s) => s.tasks);
  const [doneOpen, setDoneOpen] = useState(false);
  const treeKey = useNavSections((s) => (s.pageKey && (s.sections.length > 0 || s.hiddenApps) ? s.pageKey : null));
  const [treeOpen, setTreeOpen] = useState(true);
  const treeOf = (page: Page | null, active: boolean): Tree | null => (column && active && treeKey === navPageKey(page) ? { open: treeOpen, onToggle: () => setTreeOpen(!treeOpen) } : null);

  const { explore, active, done } = useMemo(() => {
    const live = (pages.data ?? []).filter((p) => !p.archivedAt);
    const work = live.filter((p) => p.kind === "work").sort(newestFirst);
    return { explore: live.filter((p) => p.kind === "explore").sort(byOrder), active: work.filter((p) => p.status === "active"), done: work.filter((p) => p.status !== "active") };
  }, [pages.data]);
  // The base page always exists (created on demand): link to it while the list loads or fails.
  const baseOnly = !pages.data && project;
  // A thread's own page (/threads/:n) marks the work page that holds the thread.
  const threadPage = route.name === "task" ? (pages.data ?? []).find((p) => p.taskIds.some((id) => tasks[id]?.number === route.number)) : undefined;
  const shows = (p: Page) => routeShowsPage(route, p) || threadPage?.id === p.id;
  // "Done" stays folded unless you are on one of its pages.
  const showDone = doneOpen || done.some(shows);

  const frameCount = useDesignFrameCount(slug);

  return (
    <div className="pnav__body">
      <NavSection title="Design" add={null}>
        <NavItem to={paths.design(slug)} active={route.name === "design"} lead={<Icon name="frame" size={14} />} label="Canvas" meta={frameCount ? String(frameCount) : undefined} title={frameCount ? `${plural(frameCount, "frame")} on the canvas` : "Design screens, then build them"} />
      </NavSection>

      <NavSection title="Explore" add={owner ? { label: "New explore page", onAdd: () => openNewPage("explore") } : null}>
        {pages.loading && !baseOnly && <NavSkeleton rows={2} />}
        {baseOnly && (
          <NavItem
            to={paths.board(slug)}
            active={route.name === "board" && route.page === null}
            lead={<span className="pnav__dot is-on" />}
            label={project.baseBranch}
            meta={project.screens ? String(project.screens) : undefined}
            tree={treeOf(null, route.name === "board" && route.page === null)}
          />
        )}
        {explore.map((p) => (
          <ExploreItem key={p.id} slug={slug} page={p} active={routeShowsPage(route, p)} checkoutBranch={project?.branch ?? null} tree={treeOf(p, routeShowsPage(route, p))} />
        ))}
        {pages.status === "error" && (
          <button type="button" className="pnav__error" onClick={pages.reload} title={pages.error ?? undefined}>
            <Icon name="warning" size={13} />
            <span>Couldn't load the pages · Retry</span>
          </button>
        )}
      </NavSection>

      <NavSection title="Threads & PRs" add={owner ? { label: "New thread, PR or issue page", onAdd: () => openNewPage("work") } : null}>
        {pages.loading && <NavSkeleton rows={1} />}
        {pages.data && active.length === 0 && <p className="pnav__empty">{owner ? "A board per thread, PR or issue: only the screens it touches." : "None shared with you."}</p>}
        {active.map((p) => (
          <WorkItem key={p.id} slug={slug} page={p} task={newestTask(p, tasks)} active={shows(p)} owner={owner} tree={treeOf(p, routeShowsPage(route, p))} />
        ))}
        {done.length > 0 && (
          <>
            <button type="button" className="pnav__group" aria-expanded={showDone} onClick={() => setDoneOpen(!showDone)}>
              <Icon name={showDone ? "chevron-down" : "chevron-right"} size={13} />
              <span>Done</span>
              <Count n={done.length} />
            </button>
            {showDone && done.map((p) => <WorkItem key={p.id} slug={slug} page={p} task={null} active={shows(p)} owner={owner} tree={treeOf(p, routeShowsPage(route, p))} />)}
          </>
        )}
      </NavSection>

      {owner ? <OwnerFooter slug={slug} t3={!!column} /> : <GuestFooter slug={slug} />}
    </div>
  );
}

function newestTask(page: Page, tasks: Record<string, Task>): Task | null {
  for (let i = page.taskIds.length - 1; i >= 0; i--) if (tasks[page.taskIds[i]]) return tasks[page.taskIds[i]];
  return null;
}

function NavSection({ title, add, children }: { title: string; add: { label: string; onAdd: () => void } | null; children: ReactNode }) {
  return (
    <section className="pnav__section" aria-label={title}>
      <header className="pnav__section-head">
        <span className="pnav__section-title">{title}</span>
        {add && <IconButton icon="plus" label={add.label} size="sm" onClick={add.onAdd} />}
      </header>
      <div className="pnav__list">{children}</div>
    </section>
  );
}

function NavSkeleton({ rows }: { rows: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} height={30} radius={8} className="pnav__skeleton" />
      ))}
    </>
  );
}

function NavItem({ to, active, lead, label, sub, meta, trail, title, tree }: { to: string; active: boolean; lead?: ReactNode; label: ReactNode; sub?: ReactNode; meta?: ReactNode; trail?: ReactNode; title?: string; tree?: Tree | null }) {
  const row = (
    <Link to={to} className={cx("pnav__item", active && "is-active")} aria-current={active ? "page" : undefined} title={title}>
      {lead && <span className="pnav__lead">{lead}</span>}
      <span className="pnav__text">
        <span className="pnav__label">{label}</span>
        {sub && <span className="pnav__sub">{sub}</span>}
      </span>
      {meta !== undefined && <span className="pnav__meta">{meta}</span>}
      {trail}
      {tree && (
        <IconButton
          size="sm"
          className="pnav__caret"
          icon={tree.open ? "chevron-down" : "chevron-right"}
          label={tree.open ? "Hide the sections" : "Show the sections"}
          aria-expanded={tree.open}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            tree.onToggle();
          }}
        />
      )}
    </Link>
  );
  return tree?.open ? (
    <>
      {row}
      <SectionTree />
    </>
  ) : (
    row
  );
}

/** The sections of the board on screen: jump to one (the one in view is marked); hidden ones are muted. */
function SectionTree() {
  const { sections, hiddenApps, jump } = useNavSections();
  const inView = useBoardUi((s) => s.sectionInView);
  return (
    <div className="pnav__tree" role="group" aria-label="Sections">
      {sections.map((s) => (
        <button
          key={s.id}
          type="button"
          className={cx("pnav__leaf", inView === s.id && "is-current", s.hidden && "is-hidden")}
          aria-current={inView === s.id ? "location" : undefined}
          title={s.hidden ? `${s.title} is hidden: show it` : `Jump to ${s.title}`}
          onClick={() => jump?.(s.id)}
        >
          <Icon name={PLATFORM_ICON[s.platform] ?? "monitor"} size={13} />
          <span className="pnav__leaf-label">{s.title}</span>
          {s.hidden && <span className="pnav__leaf-meta">hidden</span>}
        </button>
      ))}
      {hiddenApps && hiddenApps.apps.length > 0 && <HiddenAppsRow {...hiddenApps} />}
    </div>
  );
}

/** Apps hidden on the page for everyone: the owner shows them again from here, guests see the count. */
function HiddenAppsRow({ apps, page, onShow }: HiddenApps) {
  const label = `${apps.length} hidden`;
  const names = `${apps.map((a) => a.title).join(", ")}: hidden on ${page}`;
  if (!onShow) {
    return (
      <span className="pnav__leaf is-hidden" title={names}>
        <Icon name="eye-off" size={13} />
        <span className="pnav__leaf-label">{label}</span>
      </span>
    );
  }
  return (
    <Menu
      label={`Apps hidden on ${page}`}
      placement="right-start"
      width={280}
      items={[{ type: "label", label: `Hidden on ${page}` }, ...apps.map((a) => ({ id: a.id, label: `Show ${a.title}`, icon: "eye" as const, hint: a.id === a.title ? undefined : a.id, onSelect: () => onShow([a.id]) }))]}
      trigger={(p, { open }) => (
        <button {...p} type="button" className={cx("pnav__leaf is-hidden", open && "is-pressed")} title={names}>
          <Icon name="eye-off" size={13} />
          <span className="pnav__leaf-label">{label}</span>
        </button>
      )}
    />
  );
}

function ExploreItem({ slug, page, active, checkoutBranch, tree }: { slug: string; page: Page; active: boolean; checkoutBranch: string | null; tree: Tree | null }) {
  const { captured, screens, frontier } = page.stats;
  const meta = captured === 0 ? (page.base ? undefined : "not captured") : frontier ? `${captured} · ${frontier} more` : String(captured);
  const tip = [`${captured} of ${plural(screens, "screen")} captured`, frontier ? `${frontier} not explored yet` : null, page.production ? "production: flows only sign in and look" : null].filter(Boolean).join(" · ");
  // The base page is the main checkout's working board: say so when that checkout is on another branch.
  const sub = page.base && checkoutBranch && page.branch && checkoutBranch !== page.branch ? `checkout on ${checkoutBranch}` : undefined;
  return (
    <NavItem
      to={paths.page(slug, page)}
      active={active}
      title={tip}
      lead={<span className={cx("pnav__dot", captured > 0 && "is-on")} />}
      label={page.title}
      sub={sub}
      meta={meta}
      tree={tree}
      trail={
        page.production ? (
          <Badge tone="needs" size="sm" className="pnav__prod">
            PROD
          </Badge>
        ) : undefined
      }
    />
  );
}

const WORK_ICON = (page: Page): IconName => (page.pr ? "pull-request" : page.issue ? "flag" : "sparkle");

const DONE_LABEL: Record<Page["status"], string | null> = { active: null, applied: "Applied", merged: "Merged", discarded: "Discarded", closed: "Closed", settled: "Settled" };

/** Owner: mark a work page settled (it folds into "Done") or bring it back. */
export function settlePage(slug: string, page: Page, settled: boolean): Promise<unknown> {
  return action(() => api.updatePage(slug, page.id, { settledAt: settled ? new Date().toISOString() : null }), { success: settled ? `${page.title} settled` : `${page.title} is open again` });
}

/** The page's branch and what it is linked to: "fix-1836 · PR #1902 · Issue #1836". */
function workLinks(page: Page): string | null {
  const parts = [page.branch, page.pr ? `PR #${page.pr.number}` : null, page.issue ? `Issue #${page.issue.number}` : null].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

function WorkItem({ slug, page, task, active, owner, tree }: { slug: string; page: Page; task: Task | null; active: boolean; owner: boolean; tree: Tree | null }) {
  const number = page.pr?.number ?? page.issue?.number ?? null;
  const meta = task ? taskStateMeta(task.state, task.kind) : null;
  return (
    <NavItem
      to={paths.page(slug, page)}
      active={active}
      title={[page.title, workLinks(page), meta?.label ?? DONE_LABEL[page.status]].filter(Boolean).join(" · ")}
      lead={<Icon name={WORK_ICON(page)} size={14} />}
      label={
        <>
          {number !== null && <span className="pnav__num">#{number}</span>}
          {page.title}
        </>
      }
      sub={workLinks(page) ?? undefined}
      meta={DONE_LABEL[page.status] ?? undefined}
      tree={tree}
      trail={
        <>
          {meta && <span className={cx("pnav__status", `pnav__status--${meta.tone}`, meta.live && "is-live")} aria-label={meta.label} />}
          {owner && (page.status === "active" || page.status === "settled") && (
            <IconButton
              size="sm"
              className="pnav__settle"
              icon={page.status === "settled" ? "undo" : "check"}
              label={page.status === "settled" ? "Reopen" : "Mark settled"}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void settlePage(slug, page, page.status !== "settled");
              }}
            />
          )}
        </>
      }
    />
  );
}

// ---------------------------------------------------------------- footer

function setupLink(setup: ProjectSetup | null): { label: string; badge: ReactNode } {
  if (!setup) return { label: "Setup", badge: null };
  switch (setup.state) {
    case "new":
      return { label: "Finish setup", badge: <span className="pnav__status pnav__status--needs" aria-label="Not set up yet" /> };
    case "initializing":
      return { label: "Finish setup", badge: <span className="pnav__status pnav__status--agent is-live" aria-label="T3 is reading the repo" /> };
    case "proposed":
      return { label: "Finish setup", badge: <Badge tone="try" size="sm">Review</Badge> };
    case "ready":
      // Projects added before setup existed work as they are; setup is optional for them.
      return { label: setup.confirmedAt ? "Setup" : "Run setup", badge: null };
  }
}

/** t3: the T3 status row (desktop; phones keep the top bar's dot). */
function OwnerFooter({ slug, t3 }: { slug: string; t3: boolean }) {
  const route = useRoute();
  const { data: project } = useProject(slug);
  const { data: setup } = useSetup(slug);
  const runs = useActiveRuns().filter((r) => r.projectId === project?.id).length;
  const link = setupLink(setup);
  const onSetup = route.name === "setup";
  return (
    <footer className="pnav__foot">
      <FootLink to={paths.setup(slug)} icon="settings" label={link.label} active={onSetup && route.section !== "sign-ins"} trail={link.badge} />
      <FootLink to={paths.setup(slug, "sign-ins")} icon="users" label="Sign-ins" active={onSetup && route.section === "sign-ins"} />
      <FootLink to={paths.projectRuns(slug)} icon="play" label="Runs" active={route.name === "projectRuns"} trail={runs ? <Count n={runs} tone="agent" label={`${runs} running`} /> : null} />
      <Tooltip label="What agents learned about this project" placement="right">
        <button type="button" className="pnav__foot-link" onClick={() => setMemoryOpen(true)}>
          <Icon name="history" size={15} />
          <span>Memory</span>
        </button>
      </Tooltip>
      {t3 && <T3Row />}
    </footer>
  );
}

/** The T3 connection in words (useT3Status): the tip says more, a click opens the settings overview. */
function T3Row() {
  const { view } = useT3Status();
  if (!view) return null;
  return (
    <Tooltip label={view.tip} placement="right">
      <button type="button" className="pnav__foot-link" onClick={openT3Settings} aria-label={`${view.label}. Open settings overview.`}>
        <span className="pnav__foot-dot" aria-hidden="true">
          <span className={cx("pnav__status", `pnav__status--${view.tone}`, view.tone === "error" && "is-live")} />
        </span>
        <span>{view.label}</span>
      </button>
    </Tooltip>
  );
}

function GuestFooter({ slug }: { slug: string }) {
  const route = useRoute();
  return (
    <footer className="pnav__foot">
      <FootLink to={paths.mine(slug)} icon="comment" label="Your comments" active={route.name === "mine"} />
    </footer>
  );
}

function FootLink({ to, icon, label, active, trail }: { to: string; icon: IconName; label: string; active: boolean; trail?: ReactNode }) {
  return (
    <Link to={to} className={cx("pnav__foot-link", active && "is-active")} aria-current={active ? "page" : undefined}>
      <Icon name={icon} size={15} />
      <span>{label}</span>
      {trail}
    </Link>
  );
}
