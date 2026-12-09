// The Issue chip of a work page and what it opens: title, state, labels, the body as plain text, and
// Open on GitHub (gh issue view, through the daemon; T3 has no issues).
import type { Page } from "../../../src/shared/types";
import { api } from "../api";
import { Badge, ErrorState, Icon, Popover, RelativeTime, SkeletonText, cx } from "../ui";
import { excerpt, useFetch } from "./data";
import "./work.css";

export function IssueDetails({ slug, page }: { slug: string; page: Page }) {
  const res = useFetch(() => api.pageIssue(slug, page.id), [slug, page.id]);
  const ref = page.issue;
  if (res.loading) return <div className="work-pop"><SkeletonText lines={5} /></div>;
  if (res.error && !res.data) return <div className="work-pop"><ErrorState title="Couldn't read the issue" error={res.error} onRetry={res.reload} size="compact" /></div>;
  const issue = res.data;
  const number = issue?.number ?? ref?.number;
  const url = issue?.url ?? ref?.url;
  const state = issue?.state ?? ref?.state ?? "open";
  return (
    <div className="work-pop">
      <header className="work-pop__head">
        <h3 className="work-pop__title">
          <span className="work-pop__num">#{number}</span> {issue?.title ?? ref?.title ?? "Issue"}
        </h3>
        <div className="work-pop__chips">
          <Badge tone={state === "open" ? "done" : "agent"} icon={state === "open" ? "dot" : "check-circle"}>
            {state === "open" ? "Open" : "Closed"}
          </Badge>
          {issue?.labels.map((l) => (
            <Badge key={l} tone="neutral" variant="outline">
              {l}
            </Badge>
          ))}
        </div>
        {issue && (
          <p className="work-pop__meta">
            {issue.author && <>Opened by {issue.author}</>}
            {issue.updatedAt && (
              <>
                {issue.author ? " · " : ""}updated <RelativeTime date={issue.updatedAt} />
              </>
            )}
            {issue.assignees.length > 0 && <> · assigned to {issue.assignees.join(", ")}</>}
          </p>
        )}
      </header>
      {issue ? (
        issue.body.trim() ? <p className="work-pop__body">{excerpt(issue.body)}</p> : <p className="work-pop__empty">No description.</p>
      ) : (
        <p className="work-pop__empty">The details need the GitHub CLI (gh) signed in on this machine.</p>
      )}
      {url && (
        <footer className="work-pop__foot">
          <a className="btn btn--secondary btn--sm" href={url} target="_blank" rel="noreferrer noopener">
            <span className="btn__label">Open on GitHub</span>
            <Icon name="arrow-up-right" size={14} className="btn__icon" />
          </a>
        </footer>
      )}
    </div>
  );
}

/** The top bar chip: #n with the issue's state; opens IssueDetails. */
export function IssueChip({ slug, page }: { slug: string; page: Page }) {
  const issue = page.issue;
  if (!issue) return null;
  return (
    <Popover
      placement="bottom-end"
      width={420}
      title={`Issue #${issue.number}`}
      trigger={(p, { open }) => (
        <button {...p} type="button" className={cx("work-chip", `work-chip--${issue.state}`, open && "is-pressed")} title={issue.title} aria-label={`Issue #${issue.number}: ${issue.title} (${issue.state})`}>
          <span className="work-chip__dot" aria-hidden="true" />
          <span className="work-chip__kind">Issue</span>
          <span className="work-chip__n">#{issue.number}</span>
        </button>
      )}
    >
      <IssueDetails slug={slug} page={page} />
    </Popover>
  );
}
