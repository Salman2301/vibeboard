// The right side of every top bar: connection, T3 dot, viewer. Running work is the rail logo's ring and
// activity popover, the inbox is the rail's. The T3 status in words is the project nav's (its footer);
// useT3Status is shared by both.
import type { AppNotification } from "../../../src/shared/types";
import { navigate, paths, routeProject, useRoute } from "../router";
import { setTheme, useConnection, useT3, useTheme, useViewer } from "../state";
import { api } from "../api";
import { Avatar, Menu, Spinner, Tooltip, cx, useIsPhone, type IconName, type MenuItem, toast } from "../ui";
import { openShortcuts, openUnlock, useShell } from "./shellStore";

const isLoopback = typeof window !== "undefined" && ["localhost", "127.0.0.1", "[::1]", "::1"].includes(window.location.hostname);

// ---------------------------------------------------------------- connection

export function ConnectionPill() {
  const conn = useConnection();
  if (conn === "open" || conn === "connecting" || conn === "closed") return null;
  return (
    <span className="conn-pill" role="status">
      <Spinner size={12} />
      <span className="conn-pill__label">Reconnecting…</span>
    </span>
  );
}

// ---------------------------------------------------------------- T3

export interface T3StatusView {
  tone: "done" | "needs" | "error";
  label: string;
  tip: string;
}

/** The T3 connection in words (the badge, the project nav's footer); null while it loads or can't be read. */
export function useT3Status(): { view: T3StatusView | null; loading: boolean } {
  const { data: t3, status } = useT3();
  if (!t3) return { view: null, loading: status !== "error" };
  const days = t3.tokenExpiresAt ? Math.ceil((new Date(t3.tokenExpiresAt).getTime() - Date.now()) / 86400_000) : null;
  const expiring = t3.connected && days !== null && days <= 7;
  // Reachable but not paired is a setup step, not an outage.
  const unpaired = !t3.connected && !t3.paired && t3.environmentLabel !== null;
  const tone = unpaired ? "needs" : !t3.connected ? "error" : expiring ? "needs" : "done";
  const label = unpaired ? "Pair T3" : !t3.connected ? (t3.paired ? "T3 offline" : "T3 not found") : expiring ? `T3 token expires in ${days} ${days === 1 ? "day" : "days"}` : `T3 · ${t3.environmentLabel ?? "connected"}`;
  const tip = unpaired
    ? `T3${t3.serverVersion ? ` ${t3.serverVersion}` : ""} is running on ${t3.environmentLabel} (${t3.baseUrl}). Pair vibeboard with it to send comments as tasks.`
    : !t3.connected
      ? `Not connected to T3 at ${t3.baseUrl}${t3.error ? `: ${t3.error}` : ""}. Tasks wait in the outbox.`
      : `Connected to ${t3.baseUrl}${t3.serverVersion ? ` · T3 ${t3.serverVersion}` : ""}${days !== null ? ` · token valid ${days} more days` : ""}`;
  return { view: { tone, label, tip }, loading: false };
}

export const openT3Settings = () => navigate(paths.settings("overview"));

export function T3Badge({ compact }: { compact?: boolean }) {
  const { view, loading } = useT3Status();
  if (!view) return loading ? <span className={cx("t3-badge t3-badge--loading", compact && "t3-badge--compact")} aria-hidden="true" /> : null;
  return (
    <Tooltip label={view.tip} placement="bottom-end">
      <button type="button" className={cx("t3-badge", `t3-badge--${view.tone}`, compact && "t3-badge--compact")} onClick={openT3Settings} aria-label={`${view.label}. Open settings overview.`}>
        <span className="t3-badge__dot" aria-hidden="true" />
        {!compact && <span className="t3-badge__label">{view.label}</span>}
      </button>
    </Tooltip>
  );
}

// ---------------------------------------------------------------- notifications

export const NOTIFICATION_META: Record<AppNotification["kind"], { icon: IconName; tone: string }> = {
  iteration: { icon: "layers", tone: "try" },
  "run-failed": { icon: "error", tone: "error" },
  "guest-comment": { icon: "comment", tone: "pending" },
  "needs-you": { icon: "bell", tone: "needs" },
  "unexpected-change": { icon: "warning", tone: "unexpected" },
  applied: { icon: "check", tone: "done" },
  pr: { icon: "pull-request", tone: "agent" },
  "task-failed": { icon: "error", tone: "error" },
};

// ---------------------------------------------------------------- viewer

export function ViewerChip({ compact }: { compact?: boolean }) {
  const viewer = useViewer();
  const { theme } = useTheme();
  const route = useRoute();
  const slug = routeProject(route);
  if (!viewer) return <span className="viewer-chip viewer-chip--loading" aria-hidden="true" />;
  const owner = viewer.role === "owner";
  const themeItems: MenuItem[] = [
    { type: "label", label: "Theme" },
    { id: "t-light", label: "Light", icon: "sun", checked: theme === "light", onSelect: () => void setTheme("light") },
    { id: "t-dark", label: "Dark", icon: "moon", checked: theme === "dark", onSelect: () => void setTheme("dark") },
    { id: "t-system", label: "System", icon: "sun-moon", checked: theme === "system", onSelect: () => void setTheme("system") },
  ];
  const items: MenuItem[] = owner
    ? [
        { type: "label", label: isLoopback ? "Owner · this Mac" : "Owner · unlocked remotely" },
        { id: "settings", label: "Settings", icon: "settings", shortcut: "g s", onSelect: () => navigate(paths.settings()) },
        { id: "sharing", label: "Sharing and guests", icon: "share", onSelect: () => navigate(paths.settings("sharing")) },
        { id: "keys", label: "Keyboard shortcuts", icon: "keyboard", shortcut: "?", onSelect: openShortcuts },
        { type: "separator" },
        ...themeItems,
        ...(!isLoopback
          ? ([
              { type: "separator" },
              {
                id: "lock",
                label: "Lock owner mode",
                icon: "lock",
                onSelect: async () => {
                  try {
                    await api.lockOwner();
                    toast.success("Owner mode locked");
                  } catch (e) {
                    toast.error("Couldn't lock", e);
                  }
                },
              },
            ] as MenuItem[])
          : []),
      ]
    : [
        { type: "label", label: `Guest · ${viewer.canComment ? "can comment" : "view only"}` },
        ...(slug ? ([{ id: "mine", label: "Your comments", icon: "comment", onSelect: () => navigate(paths.mine(slug)) }] as MenuItem[]) : []),
        { id: "unlock", label: "Unlock owner mode…", icon: "unlock", onSelect: openUnlock },
        { id: "keys", label: "Keyboard shortcuts", icon: "keyboard", shortcut: "?", onSelect: openShortcuts },
        { type: "separator" },
        ...themeItems,
      ];
  const author = { kind: owner ? ("owner" as const) : ("guest" as const), name: viewer.name };
  return (
    <Menu
      label={owner ? "You" : viewer.name}
      width={250}
      items={items}
      trigger={(p, { open }) => (
        <button {...p} type="button" className={cx("viewer-chip", open && "is-pressed", compact && "viewer-chip--compact")} aria-label={`${owner ? "You (owner)" : `${viewer.name} (guest)`}: account menu`}>
          <Avatar author={author} size={22} titled={false} />
          {!compact && <span className="viewer-chip__name">{owner ? "You" : viewer.name}</span>}
          {!compact && <span className={cx("viewer-chip__role", !owner && "viewer-chip__role--guest")}>{owner ? "Owner" : "Guest"}</span>}
        </button>
      )}
    />
  );
}

/** The whole cluster, condensed on phones. */
export function GlobalCluster() {
  const viewer = useViewer();
  const phone = useIsPhone();
  const owner = viewer?.role === "owner";
  // Desktop: the project nav's footer says how T3 is; without the nav column, just its dot.
  const slug = routeProject(useRoute());
  const navPinned = useShell((s) => s.navPinned);
  const navShown = !!slug && navPinned;
  return (
    <div className="global-cluster">
      <ConnectionPill />
      {owner && (phone || !navShown) && <T3Badge compact />}
      <ViewerChip compact={phone} />
    </div>
  );
}

