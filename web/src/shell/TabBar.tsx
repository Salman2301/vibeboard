// Phone navigation: a bottom tab bar (Pages, Comments, Tasks, Runs, More inside a project;
// Home, Inbox, Runs, Tables, More elsewhere) and the More sheet (projects, pages, theme, account).
// Pages opens the project nav sheet; Comments and Tasks open on the board of the page you're on.
import { navigate, paths, routeBoardPath, routeProject, useQueryParam, useRoute } from "../router";
import { setTheme, useActiveRuns, useNotifications, useProject, useProjects, useTheme, useViewer } from "../state";
import { Avatar, Icon, Monogram, Segmented, Sheet, cx, type IconName } from "../ui";
import { openUnlock, setMoreOpen, setNavSheet, useShell } from "./shellStore";

interface Tab {
  id: string;
  label: string;
  icon: IconName;
  active: boolean;
  count?: number;
  onPress: () => void;
}

export function TabBar() {
  const route = useRoute();
  const panel = useQueryParam("panel");
  const slug = routeProject(route);
  const viewer = useViewer();
  const owner = viewer?.role === "owner";
  const { data: project } = useProject(slug);
  const runs = useActiveRuns();
  const { unread } = useNotifications();
  const more = useShell((s) => s.more);
  const navSheet = useShell((s) => s.navSheet);
  const onBoard = (query: { panel?: "comments" | "tasks" }) => navigate(routeBoardPath(route, query) ?? paths.home());

  const tabs: Tab[] = slug
    ? [
        { id: "pages", label: "Pages", icon: "layers", active: navSheet || (!more && route.name === "board" && !panel), onPress: () => setNavSheet(true) },
        { id: "comments", label: "Comments", icon: "comment", active: route.name === "board" && panel === "comments", count: project?.openComments, onPress: () => onBoard({ panel: "comments" }) },
        ...(owner
          ? [
              { id: "tasks", label: "Threads", icon: "sparkle" as IconName, active: route.name === "task" || (route.name === "board" && panel === "tasks"), count: project?.tasksReview, onPress: () => onBoard({ panel: "tasks" }) },
              { id: "runs", label: "Runs", icon: "play" as IconName, active: route.name === "projectRuns", count: runs.filter((r) => r.projectId === project?.id).length, onPress: () => navigate(paths.projectRuns(slug)) },
            ]
          : [{ id: "mine", label: "Yours", icon: "user" as IconName, active: route.name === "mine", onPress: () => navigate(paths.mine(slug)) }]),
      ]
    : owner
      ? [
          { id: "home", label: "Home", icon: "home", active: route.name === "home", onPress: () => navigate(paths.home()) },
          { id: "inbox", label: "Inbox", icon: "inbox", active: route.name === "inbox", count: unread, onPress: () => navigate(paths.inbox()) },
          { id: "runs", label: "Runs", icon: "play", active: route.name === "runs", count: runs.length, onPress: () => navigate(paths.runs()) },
          { id: "tables", label: "Stations", icon: "table", active: route.name === "tables", onPress: () => navigate(paths.tables()) },
        ]
      : [{ id: "home", label: "Home", icon: "home", active: route.name === "home", onPress: () => navigate(paths.home()) }];
  tabs.push({ id: "more", label: "More", icon: "more", active: more, onPress: () => setMoreOpen(true) });

  return (
    <>
      <nav className="tabbar" aria-label="Main">
        {tabs.map((t) => (
          <button key={t.id} type="button" className={cx("tabbar__tab", t.active && "is-active")} aria-current={t.active ? "page" : undefined} onClick={t.onPress}>
            <span className="tabbar__icon">
              <Icon name={t.icon} size={21} />
              {t.count ? (
                <span className="count-bubble count-bubble--accent" aria-hidden="true">
                  {t.count > 99 ? "99+" : t.count}
                </span>
              ) : null}
            </span>
            <span className="tabbar__label">{t.label}</span>
            {t.count ? <span className="sr-only">, {t.count}</span> : null}
          </button>
        ))}
      </nav>
      <MoreSheet />
    </>
  );
}

function MoreSheet() {
  const open = useShell((s) => s.more);
  const route = useRoute();
  const slug = routeProject(route);
  const viewer = useViewer();
  const owner = viewer?.role === "owner";
  const { data: projects } = useProjects();
  const { theme } = useTheme();
  const go = (to: string) => {
    setMoreOpen(false);
    navigate(to);
  };
  const links: { label: string; icon: IconName; to: string; show: boolean }[] = [
    { label: "Home", icon: "home", to: paths.home(), show: true },
    { label: "Your comments", icon: "comment", to: slug ? paths.mine(slug) : "", show: !owner && !!slug },
    { label: "Inbox", icon: "inbox", to: paths.inbox(), show: owner },
    { label: "Stations", icon: "table", to: paths.tables(), show: owner },
    { label: "All runs", icon: "play", to: paths.runs(), show: owner },
    { label: "Settings", icon: "settings", to: paths.settings(), show: owner },
    { label: "Add project", icon: "plus", to: paths.newProject(), show: owner },
  ];
  return (
    <Sheet open={open} onClose={() => setMoreOpen(false)} title="More" height="auto">
      <div className="more">
        <div className="more__section">
          <div className="more__label">Projects</div>
          <div className="more__projects">
            {projects?.map((p) => (
              <button key={p.id} type="button" className={cx("more__project", slug === p.slug && "is-active")} onClick={() => go(paths.board(p.slug))}>
                <Monogram name={p.name} color={p.color} size={36} />
                <span className="more__project-name">{p.name}</span>
                {p.tasksReview > 0 && <span className="more__project-meta">{p.tasksReview} to review</span>}
              </button>
            ))}
          </div>
        </div>
        <div className="more__section">
          {links
            .filter((l) => l.show)
            .map((l) => (
              <button key={l.label} type="button" className="more__link" onClick={() => go(l.to)}>
                <Icon name={l.icon} size={18} />
                <span>{l.label}</span>
                <Icon name="chevron-right" size={15} className="more__chev" />
              </button>
            ))}
        </div>
        <div className="more__section">
          <div className="more__label">Appearance</div>
          <Segmented
            label="Theme"
            value={theme}
            onChange={(t) => void setTheme(t)}
            items={[
              { id: "light", label: "Light", icon: "sun" },
              { id: "dark", label: "Dark", icon: "moon" },
              { id: "system", label: "System", icon: "sun-moon" },
            ]}
          />
        </div>
        {viewer && (
          <div className="more__section more__account">
            <Avatar author={{ kind: owner ? "owner" : "guest", name: viewer.name }} size={32} />
            <div className="more__who">
              <span className="more__who-name">{owner ? `${viewer.name} (you)` : viewer.name}</span>
              <span className="more__who-role">{owner ? "Owner" : viewer.canComment ? "Guest · can comment" : "Guest · view only"}</span>
            </div>
            {!owner && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => {
                  setMoreOpen(false);
                  openUnlock();
                }}
              >
                <Icon name="unlock" size={14} />
                <span className="btn__label">Unlock owner</span>
              </button>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}
