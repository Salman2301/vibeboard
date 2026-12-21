// The top bar every page renders first. Slots: title / breadcrumb (left), center, actions (right,
// before the global cluster). Also sets document.title.
//
//   <TopBar project={slug} title="Runs" actions={<Button>Capture</Button>} />
import { useEffect, useMemo, type ReactNode } from "react";
import type { Page } from "../../../src/shared/types";
import { Link, navigate, paths, routeShowsPage, useRoute } from "../router";
import { usePages, useProject, useProjects, useViewer } from "../state";
import { Icon, IconButton, Menu, Monogram, cx, useIsPhone, type MenuItem } from "../ui";
import { useBusy } from "./Activity";
import { GlobalCluster } from "./GlobalCluster";
import { NAV_SHORTCUT, navIsColumn, setNavSheet, setNavPinned, toggleNav, useShell } from "./shellStore";

export interface TopBarProps {
  /** Page title (also the document title unless docTitle is given). */
  title?: ReactNode;
  docTitle?: string;
  /** A project slug: the page's project. The project switcher lives in the pages nav, never in this bar. */
  project?: string | null;
  /** Extra crumbs between the project and the title. */
  crumbs?: { label: string; to: string }[];
  center?: ReactNode;
  actions?: ReactNode;
  /** Keep the center slot on phones (hidden by default). */
  centerOnPhone?: boolean;
  /** Accepted and ignored: the bar shows the title with or without the nav. */
  navShowsPage?: boolean;
  className?: string;
}

/** Sets document.title; a "● " leads it while a thread works or a capture runs. */
export function useDocumentTitle(title: string | null | undefined): void {
  const busy = useBusy();
  useEffect(() => {
    document.title = `${busy ? "\u25cf " : ""}${title ? `${title} · vibeboard` : "vibeboard"}`;
  }, [title, busy]);
}

/** The project switcher's items: every project, then Home and (owner) Add project. */
export function useProjectMenuItems(slug: string): MenuItem[] {
  const { data: projects } = useProjects();
  const viewer = useViewer();
  return [
    { type: "label", label: "Projects" },
    ...(projects ?? []).map((p) => ({
      id: p.id,
      label: p.name,
      hint: p.branch ?? undefined,
      checked: p.slug === slug,
      onSelect: () => navigate(paths.board(p.slug)),
    })),
    { type: "separator" },
    { id: "home", label: "All projects", icon: "home", onSelect: () => navigate(paths.home()) },
    ...(viewer?.role === "owner" ? ([{ id: "new", label: "Add project", icon: "plus", onSelect: () => navigate(paths.newProject()) }] as MenuItem[]) : []),
  ];
}

/**
 * The page title with a menu of the project's pages, for when the pages nav is not a column (it floats,
 * closed). With the nav pinned the title is plain text: the nav lists the pages.
 */
function PageTitleMenu({ slug, title }: { slug: string; title: ReactNode }) {
  const route = useRoute();
  const { data: project } = useProject(slug);
  const pages = usePages(slug);
  const floats = useShell((s) => s.navFloats);
  const items = useMemo<MenuItem[]>(() => {
    const live = (pages.data ?? []).filter((p) => !p.archivedAt);
    const explore = live.filter((p) => p.kind === "explore").sort((a, b) => Number(b.base) - Number(a.base) || a.order - b.order);
    const work = live.filter((p) => p.kind === "work" && p.status === "active").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const row = (p: Page): MenuItem => ({ id: p.id, label: p.title, icon: p.kind === "work" ? "sparkle" : undefined, checked: routeShowsPage(route, p), onSelect: () => navigate(paths.page(slug, p)) });
    return [
      { type: "label", label: project?.name ?? slug },
      ...explore.map(row),
      ...(work.length ? ([{ type: "separator" }, { type: "label", label: "Threads and PRs" }, ...work.map(row)] as MenuItem[]) : []),
      // Pinning shows nothing on a page where the nav always floats (the design canvas).
      ...(floats ? [] : ([{ type: "separator" }, { id: "pin", label: "Pin the pages", icon: "sidebar", shortcut: NAV_SHORTCUT, onSelect: () => setNavPinned(true) }] as MenuItem[])),
    ];
  }, [pages.data, route, slug, project?.name, floats]);
  return (
    <Menu
      label="Pages"
      placement="bottom-start"
      width={260}
      items={items}
      trigger={(p, { open }) => (
        <button {...p} type="button" className={cx("topbar__title-btn", open && "is-pressed")}>
          <h1 className="topbar__title">{title}</h1>
          <Icon name="chevron-down" size={13} className="topbar__title-chev" />
        </button>
      )}
    />
  );
}

/** Phones: the project name with the page title under it; opens the project nav (its pages, and the project switcher). */
function PhoneProjectTitle({ slug, page }: { slug: string; page: ReactNode }) {
  const { data: project } = useProject(slug);
  const open = useShell((s) => s.navSheet);
  return (
    <button type="button" className={cx("crumb-project crumb-project--stacked", open && "is-pressed")} aria-haspopup="dialog" aria-expanded={open} aria-label="Pages of this project" onClick={() => setNavSheet(true)}>
      {project ? <Monogram name={project.name} color={project.color} size={28} /> : <span className="crumb-project__ph" />}
      <span className="crumb-project__stack">
        <span className="crumb-project__name">{project?.name ?? slug}</span>
        <span className="crumb-project__page">{page}</span>
      </span>
      <Icon name="chevron-down" size={13} className="crumb-project__chev" />
    </button>
  );
}

export function TopBar({ title, docTitle, project, crumbs, center, actions, centerOnPhone, className }: TopBarProps) {
  const phone = useIsPhone();
  const { data: proj } = useProject(project ?? null);
  const navPinned = useShell(navIsColumn);
  const textTitle = docTitle ?? (typeof title === "string" ? title : undefined);
  useDocumentTitle(textTitle ? (proj ? `${textTitle} · ${proj.name}` : textTitle) : proj?.name);
  // The pages nav is a column beside the page, or it floats (closed or over the page). Only then does
  // the bar need a way to the pages. It never shows the project switcher: the nav's header is that.
  const inNav = !!project && !phone && navPinned;
  const menuTitle = !!project && !phone && !navPinned && !!title;
  return (
    <header className={cx("topbar", className)}>
      <div className="topbar__left">
        {project && !phone && !navPinned && <IconButton icon="sidebar" label="Show pages" shortcut={NAV_SHORTCUT} size="sm" className="topbar__nav-toggle" onClick={toggleNav} />}
        {project && phone && <PhoneProjectTitle slug={project} page={title ?? ""} />}
        {phone && project && title && <h1 className="sr-only">{title}</h1>}
        {!phone &&
          crumbs?.map((c) => (
            <span key={c.to} className="topbar__crumb">
              <Link to={c.to} className="topbar__crumb-link">
                {c.label}
              </Link>
              {/* The chevron is drawn; screen readers and copied text get a slash ("main / #5", not "main#5"). */}
              <Icon name="chevron-right" size={13} className="topbar__sep" aria-hidden="true" />
              <span className="sr-only"> / </span>
            </span>
          ))}
        {title && !(phone && project) && (menuTitle && project ? <PageTitleMenu slug={project} title={title} /> : <h1 className={cx("topbar__title", inNav && "topbar__title--plain")}>{title}</h1>)}
      </div>
      {center && (!phone || centerOnPhone) && <div className="topbar__center">{center}</div>}
      <div className="topbar__right">
        {actions && <div className="topbar__actions">{actions}</div>}
        {actions && !phone && <span className="topbar__divider" aria-hidden="true" />}
        <GlobalCluster />
      </div>
    </header>
  );
}
