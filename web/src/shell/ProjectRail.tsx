// The left rail (desktop, 48px): the logo (a ring while anything works; opens the activity popover),
// a monogram per project (badges: tries to review, failing flows; a dot while a thread works), add
// project, and machine-wide pages at the bottom (Tables, Runs, Inbox, Settings).
import type { ReactNode } from "react";
import type { ProjectSummary } from "../../../src/shared/types";
import { api } from "../api";
import { Link, paths, routeProject, useRoute, type Route } from "../router";
import { useActiveRuns, useNotifications, useProjects, useTables, useViewer } from "../state";
import { ActivityLogo } from "./Activity";
import { navIsColumn, setNavOverlay, useShell } from "./shellStore";
import { Icon, Monogram, Skeleton, Tooltip, cx, plural, type IconName } from "../ui";

function projectTip(p: ProjectSummary): string {
  const bits: string[] = [];
  if (p.tasksReview) bits.push(plural(p.tasksReview, "try", "tries") + " to review");
  if (p.failingFlows) bits.push(plural(p.failingFlows, "failing flow"));
  if (p.tasksWorking) bits.push(`${p.tasksWorking} working`);
  if (p.pendingApproval) bits.push(`${p.pendingApproval} to approve`);
  return bits.length ? `${p.name} · ${bits.join(" · ")}` : p.name;
}

function RailProject({ p, active }: { p: ProjectSummary; active: boolean }) {
  const column = useShell(navIsColumn);
  // A floating nav opens when the pointer rests on the active project.
  const onEnter = active && !column ? () => setNavOverlay(true) : undefined;
  return (
    <Tooltip label={projectTip(p)} placement="right">
      <Link to={paths.board(p.slug)} className={cx("rail__project", active && "is-active")} aria-label={projectTip(p)} aria-current={active ? "page" : undefined} onMouseEnter={onEnter}>
        <span className="rail__indicator" aria-hidden="true" />
        <Monogram name={p.name} color={p.color} size={32} src={p.icon ? api.iconUrl(p.slug) : null} />
        {p.tasksReview > 0 && (
          <span className="rail__badge rail__badge--try" aria-hidden="true">
            {p.tasksReview > 9 ? "9+" : p.tasksReview}
          </span>
        )}
        {p.failingFlows > 0 ? <span className="rail__dot rail__dot--error" aria-hidden="true" /> : p.tasksWorking > 0 && <span className="rail__dot rail__dot--agent" aria-hidden="true" />}
      </Link>
    </Tooltip>
  );
}

function RailNav({ to, icon, label, active, count, countTone = "neutral", dot }: { to: string; icon: IconName; label: string; active: boolean; count?: number; countTone?: "neutral" | "accent" | "agent" | "error"; dot?: "error" | null }) {
  const full = count ? `${label} · ${count}` : label;
  return (
    <Tooltip label={full} placement="right">
      <Link to={to} className={cx("rail__nav", active && "is-active")} aria-label={full} aria-current={active ? "page" : undefined}>
        <Icon name={icon} size={19} />
        {count ? (
          <span className={cx("count-bubble", `count-bubble--${countTone}`)} aria-hidden="true">
            {count > 99 ? "99+" : count}
          </span>
        ) : null}
        {dot && <span className={cx("rail__dot", `rail__dot--${dot}`)} aria-hidden="true" />}
      </Link>
    </Tooltip>
  );
}

const is = (route: Route, ...names: Route["name"][]) => names.includes(route.name);

export function ProjectRail({ footer }: { footer?: ReactNode }) {
  const route = useRoute();
  const slug = routeProject(route);
  const viewer = useViewer();
  const owner = viewer?.role === "owner";
  const { data: projects, loading } = useProjects();
  const runs = useActiveRuns();
  const { unread } = useNotifications();
  const { data: tables } = useTables();
  const down = owner ? (tables?.tables.filter((t) => t.health === "unhealthy" || t.health === "missing").length ?? 0) : 0;
  return (
    <nav className="rail on-ink" aria-label="Projects and pages">
      <ActivityLogo homeActive={route.name === "home"} />
      <div className="rail__sep" />
      <div className="rail__projects">
        {loading && !projects && [0, 1].map((i) => <Skeleton key={i} width={32} height={32} radius={9} className="rail__skeleton" />)}
        {projects?.map((p) => (
          <RailProject key={p.id} p={p} active={slug === p.slug} />
        ))}
        {owner && (
          <Tooltip label="Add project" placement="right">
            <Link to={paths.newProject()} className={cx("rail__add", route.name === "new" && "is-active")} aria-label="Add project">
              <Icon name="plus" size={18} />
            </Link>
          </Tooltip>
        )}
      </div>
      <div className="rail__bottom">
        {owner && <RailNav to={paths.tables()} icon="table" label="Stations" active={is(route, "tables")} dot={down ? "error" : null} />}
        {owner && <RailNav to={paths.runs()} icon="play" label="Runs" active={is(route, "runs")} count={runs.length} countTone="agent" />}
        {owner && <RailNav to={paths.inbox()} icon="inbox" label="Inbox" active={is(route, "inbox")} count={unread} countTone="accent" />}
        {owner && <RailNav to={paths.settings()} icon="settings" label="Settings" active={is(route, "settings")} />}
        {footer}
      </div>
    </nav>
  );
}
