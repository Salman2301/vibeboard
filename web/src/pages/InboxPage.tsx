// Inbox: every notification, grouped by day, with read state and click-through.
import { useMemo, useState } from "react";
import type { AppNotification } from "../../../src/shared/types";
import { navigate } from "../router";
import { Page } from "../shell/Page";
import { NOTIFICATION_META } from "../shell/GlobalCluster";
import { markNotificationsRead, useNotifications } from "../state";
import { Button, EmptyState, ErrorState, Icon, IconButton, RelativeTime, Segmented, Skeleton, cx } from "../ui";
import { ProjectChip, dayLabel, useProjectMap } from "./common";
import "./pages.css";

const KIND_LABEL: Record<AppNotification["kind"], string> = {
  iteration: "Try ready",
  "run-failed": "Run failed",
  "guest-comment": "Guest comment",
  "needs-you": "Needs you",
  "unexpected-change": "Unexpected change",
  applied: "Applied",
  pr: "Pull request",
  "task-failed": "Thread failed",
};

export function InboxPage() {
  const res = useNotifications();
  const pmap = useProjectMap();
  const [filter, setFilter] = useState<"all" | "unread">("all");
  const list = useMemo(() => (res.data ?? []).filter((n) => filter === "all" || !n.readAt).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)), [res.data, filter]);
  const groups = useMemo(() => {
    const out: { label: string; items: AppNotification[] }[] = [];
    for (const n of list) {
      const label = dayLabel(n.createdAt);
      const last = out.at(-1);
      if (last?.label === label) last.items.push(n);
      else out.push({ label, items: [n] });
    }
    return out;
  }, [list]);

  const open = (n: AppNotification) => {
    if (!n.readAt) void markNotificationsRead([n.id]);
    navigate(n.link);
  };

  return (
    <Page
      title="Inbox"
      width="narrow"
      actions={
        <Button size="sm" icon="check" disabled={res.unread === 0} onClick={() => void markNotificationsRead("all")}>
          Mark all read
        </Button>
      }
    >
      <div className="inbox__bar">
        <h2 className="inbox__h">
          Inbox {res.unread > 0 && <span className="inbox__unread">{res.unread} unread</span>}
        </h2>
        <Segmented
          size="sm"
          label="Show"
          value={filter}
          onChange={setFilter}
          items={[
            { id: "all", label: "All" },
            { id: "unread", label: `Unread${res.unread ? ` · ${res.unread}` : ""}` },
          ]}
        />
      </div>
      {res.status === "error" && !res.data ? (
        <ErrorState title="Couldn't load the inbox" error={res.error} onRetry={res.reload} />
      ) : res.loading ? (
        <div className="inbox__group">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} height={68} radius={12} />
          ))}
        </div>
      ) : list.length === 0 ? (
        <EmptyState icon="inbox" title={filter === "unread" ? "Nothing unread" : "Your inbox is empty"} size="page">
          Tries ready, failed runs, guest comments waiting, threads that need you, unexpected changes, applies and PRs land here.
        </EmptyState>
      ) : (
        groups.map((g) => (
          <section key={g.label} className="inbox__group" aria-label={g.label}>
            <h3 className="inbox__day">{g.label}</h3>
            <ul className="inbox__list">
              {g.items.map((n) => {
                const meta = NOTIFICATION_META[n.kind];
                const project = n.projectId ? pmap[n.projectId] : null;
                return (
                  <li key={n.id} className={cx("inbox-item", !n.readAt && "is-unread")}>
                    <button type="button" className="inbox-item__main" onClick={() => open(n)}>
                      <span className={cx("inbox-item__icon", `tone-${meta.tone}`)} aria-hidden="true">
                        <Icon name={meta.icon} size={16} />
                      </span>
                      <span className="inbox-item__text">
                        <span className="inbox-item__top">
                          <span className="inbox-item__kind">{KIND_LABEL[n.kind]}</span>
                          {project && <ProjectChip project={project} size={14} />}
                          <RelativeTime date={n.createdAt} className="inbox-item__time" />
                        </span>
                        <span className="inbox-item__title">{n.title}</span>
                        {n.body && <span className="inbox-item__body">{n.body}</span>}
                      </span>
                      {!n.readAt && <span className="inbox-item__dot" aria-label="Unread" />}
                    </button>
                    {!n.readAt && <IconButton icon="check" label="Mark read" size="sm" className="inbox-item__read" onClick={() => void markNotificationsRead([n.id])} />}
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}
    </Page>
  );
}
