// The board sidebar's Git and Files tabs. Git: the page's checkout, lazygit-style — its branch (a switcher), whose
// checkout it is and where it stands (web/src/git/Header.tsx), then sections: Changes (stage, unstage, discard with
// Undo, ignore, hunks), the commit box, Stashes, Worktrees, Submodules, and the commit graph newest first with its
// lanes, refs and push state, where a commit opens in place with the files it changed and their diffs. Every action
// answers the checkout's fresh status (web/src/git/state.ts); a read-only checkout (a task's, a page worktree) shows
// the same lists without actions. Files: the work page's file explorer (FilesBody), narrowed to the sidebar.
import { useEffect, useMemo, useState } from "react";
import type { ChangedFile, GitCommitDetail, GitGraphRow, GitRefKind, Page } from "../../../src/shared/types";
import { api } from "../api";
import { openCode } from "../code/store";
import { Changes } from "../git/Changes";
import { CommitBox } from "../git/CommitBox";
import { GitHead } from "../git/Header";
import { Operation } from "../git/Operation";
import { FilePath, OutputBlock, Section } from "../git/parts";
import { PullRecovery } from "../git/PullRecovery";
import { Stashes } from "../git/Stashes";
import { useGitWork } from "../git/state";
import { Submodules } from "../git/Submodules";
import { Worktrees } from "../git/Worktrees";
import { useViewer } from "../state";
import { Badge, Button, Callout, CopyButton, DiffTable, EmptyState, ErrorState, Icon, IconButton, RelativeTime, Skeleton, SkeletonText, cx, formatDateTime, parseUnifiedDiff, plural, shortSha } from "../ui";
import { FilesBody } from "../work/FilesPanel";
import { useEditors, useFetch } from "../work/data";
import "./gittree.css";

/** Commits per fetch; Load more asks for this many more. */
const PAGE_SIZE = 50;
/** The most the daemon lays out (gitpanel.ts GRAPH_MAX): Load more stops there. */
const MAX_COMMITS = 300;

// The graph cell: one lane per column, every row ROW_H tall so the lines of one row meet the next.
const LANE = 12;
const PAD = 4;
const ROW_H = 28;
const DOT_R = 3.5;
/** A wider graph is cut there: the subject keeps its room. */
const MAX_COLS = 10;
/** Lane colours cycle through this many (gittree.css: .gtree-lane-N). */
const LANE_COLOURS = 6;

const laneX = (c: number): number => PAD + c * LANE + LANE / 2;
const laneClass = (c: number): string => `gtree-lane-${c % LANE_COLOURS}`;

/** A line from (x1, y1) down to (x2, y2): straight in one lane, else a smooth S that leaves and lands vertically. */
function curve(x1: number, y1: number, x2: number, y2: number): string {
  if (x1 === x2) return `M${x1} ${y1}V${y2}`;
  const ym = (y1 + y2) / 2;
  return `M${x1} ${y1}C${x1} ${ym} ${x2} ${ym} ${x2} ${y2}`;
}

/** The page's checkout: working tree, commit box, stashes, worktrees, submodules, commit graph. Remounted per page. */
export function GitTreePanel({ slug, page }: { slug: string; page: Page }) {
  // BoardPage shows the tab to the owner only; nothing here may load for anyone else.
  const owner = useViewer()?.role === "owner";
  return owner ? <GitTree key={`${slug}/${page.id}`} slug={slug} page={page} /> : null;
}

function GitTree({ slug, page }: { slug: string; page: Page }) {
  const work = useGitWork(slug, page);
  const editors = useEditors(slug, page);
  const status = work.status;
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<"refresh" | "more" | null>(null);
  // HEAD moving (a commit, a switch) redraws the graph; the old one stays until the new one is read.
  const res = useFetch(() => api.pageGitGraph(slug, page.id, limit), [slug, page.id, page.updatedAt, limit, status?.head, status?.branch]);
  useEffect(() => {
    setBusy(null);
  }, [res.data, res.error]);
  const graph = res.data;
  const rows = useMemo(() => graph?.rows ?? [], [graph]);
  const cols = useMemo(() => {
    let max = 0;
    for (const r of rows) max = Math.max(max, r.lane, ...r.up, ...r.down.map((d) => Math.max(d.from, d.to)));
    return Math.min(max + 1, MAX_COLS);
  }, [rows]);
  const width = PAD * 2 + cols * LANE;
  const local = rows.filter((r) => r.state === "local").length;
  // Newest first, the local commits usually lead: the divider marks where the pushed history starts only when
  // nothing local follows it (a newer upstream can interleave them; the rows' own marks tell then).
  const firstPushed = rows.findIndex((r) => r.state === "pushed");
  const split = firstPushed > 0 && rows.slice(firstPushed).every((r) => r.state === "pushed") ? firstPushed : -1;
  const branch = graph ? (graph.branch ?? (graph.head ? `${shortSha(graph.head)} (detached)` : "No branch yet")) : (page.branch ?? "Git");
  const refresh = () => {
    setBusy("refresh");
    res.reload();
    work.reload();
  };

  return (
    <div className="side-panel gtree">
      <div className="side-panel__head">
        {status ? (
          <GitHead work={work} refreshing={busy === "refresh"} onRefresh={refresh} />
        ) : (
          <>
            <div className="gtree-head">
              <div className="side-panel__title gtree-head__branch" title={graph?.branch ?? undefined}>
                <Icon name="git-branch" size={15} />
                <span className="mono">{branch}</span>
              </div>
              <div className="side-panel__sub">
                {graph ? (
                  <>
                    {graph.upstream ? (
                      <>
                        tracks <span className="mono">{graph.upstream}</span>
                      </>
                    ) : (
                      "No upstream"
                    )}{" "}
                    · base <span className="mono">{graph.base}</span>
                    {!graph.checkout && " · not checked out"}
                  </>
                ) : (
                  "Commits, newest first"
                )}
              </div>
              {graph && (graph.ahead > 0 || graph.behind > 0) && (
                <div className="gtree-head__chips">
                  {graph.ahead > 0 && (
                    <Badge tone="needs" title={`${plural(graph.ahead, "commit")} ${graph.upstream ?? "the upstream"} lacks`}>
                      ↑{graph.ahead} to push
                    </Badge>
                  )}
                  {graph.behind > 0 && (
                    <Badge tone="agent" title={`${plural(graph.behind, "commit")} on ${graph.upstream ?? "the upstream"} this branch lacks`}>
                      ↓{graph.behind} to pull
                    </Badge>
                  )}
                </div>
              )}
            </div>
            <IconButton icon="refresh" label="Refresh" size="sm" loading={busy === "refresh"} onClick={refresh} />
          </>
        )}
      </div>
      {status?.operation && <Operation work={work} />}
      <div className="side-panel__list">
        {work.output && work.output.key !== "commit" && (work.output.pull ? <PullRecovery work={work} output={work.output} /> : <OutputBlock output={work.output} onClose={work.clearOutput} className="gtree-out--top" files={status?.files.map((f) => f.path)} />)}
        {status && !status.checkout.writable && status.checkout.reason && (
          <Callout tone="info" icon="lock" className="gtree-callout">
            {status.checkout.reason}
          </Callout>
        )}
        {status && work.error && (
          <div className="gtree-error" role="alert">
            <Icon name="warning" size={13} />
            <span className="gtree-error__text">Couldn't refresh the working tree: {work.error}</span>
            <Button size="sm" variant="ghost" onClick={work.reload}>
              Retry
            </Button>
          </div>
        )}
        {status ? (
          <>
            <Changes work={work} editors={editors} />
            {status.checkout.writable && <CommitBox work={work} />}
            <Stashes work={work} />
          </>
        ) : work.loading ? (
          <SkeletonText lines={3} className="gtree-work-wait" />
        ) : work.code === "no_checkout" ? (
          <p className="gtree-note gtree-nocheckout">{work.error} Its commits are read from git below.</p>
        ) : work.error ? (
          <ErrorState title="Couldn't read the working tree" error={work.error} onRetry={work.reload} size="compact" />
        ) : null}
        <Worktrees work={work} />
        {status && <Submodules work={work} />}
        <Section id="commits" title="Commits" sub={local > 0 ? `${local} not pushed` : undefined}>
          {() =>
            !graph ? (
              res.code === "no_head" ? (
                <NoCommits />
              ) : res.error ? (
                <ErrorState title="Couldn't read the commit graph" error={res.error} onRetry={res.reload} size="compact" />
              ) : (
                <GraphSkeleton />
              )
            ) : (
              <>
                {res.error && (
                  <div className="gtree-error" role="alert">
                    <Icon name="warning" size={13} />
                    <span className="gtree-error__text">Couldn't refresh: {res.error}</span>
                    <Button size="sm" variant="ghost" onClick={res.reload}>
                      Retry
                    </Button>
                  </div>
                )}
                {rows.length === 0 ? (
                  <NoCommits />
                ) : (
                  <ul className="gtree-rows">
                    {rows.flatMap((r, i) => {
                      const isOpen = open === r.sha;
                      return [
                        i === split ? (
                          <li key={`${r.sha}/pushed`} className="gtree-divider" role="separator" style={{ paddingLeft: width + 4 }}>
                            <Rail cols={r.up} width={width} />
                            Pushed
                          </li>
                        ) : null,
                        <li key={r.sha} className={cx("gtree-item", isOpen && "is-open")}>
                          <button
                            type="button"
                            className={cx("gtree-row", r.state === "local" && "is-local")}
                            aria-expanded={isOpen}
                            title={`${r.subject}\n${r.author} · ${formatDateTime(r.date)}${r.state === "local" ? " · not pushed" : ""}`}
                            onClick={() => setOpen(isOpen ? null : r.sha)}
                          >
                            <GraphCell row={r} width={width} head={r.sha === graph.head} />
                            <span className="gtree-row__sha">{shortSha(r.sha)}</span>
                            <Refs refs={r.refs} current={graph.branch} />
                            <span className="gtree-row__subject">{r.subject}</span>
                            <RelativeTime date={r.date} className="gtree-row__time" />
                          </button>
                          {isOpen && <CommitDetail slug={slug} page={page} sha={r.sha} width={width} rail={[...new Set(r.down.map((d) => d.to))]} />}
                        </li>,
                      ];
                    })}
                  </ul>
                )}
                {graph.hasMore && limit < MAX_COMMITS && (
                  <div className="gtree-more">
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="chevron-down"
                      loading={busy === "more"}
                      onClick={() => {
                        setBusy("more");
                        setLimit((n) => Math.min(n + PAGE_SIZE, MAX_COMMITS));
                      }}
                    >
                      Load more
                    </Button>
                  </div>
                )}
              </>
            )
          }
        </Section>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- graph

/**
 * One row's slice of the graph. A line entering from above either converges into this commit's dot (its own
 * lane, or a lane no edge leaves from) or passes through to the down edge that continues it; down edges run
 * from the centre to the next row's top. A line takes the colour of the column it comes from or leads to.
 */
function GraphCell({ row, width, head }: { row: GitGraphRow; width: number; head: boolean }) {
  const mid = ROW_H / 2;
  const dot = laneX(row.lane);
  return (
    <svg className="gtree-graph" width={width} height={ROW_H} viewBox={`0 0 ${width} ${ROW_H}`} aria-hidden="true">
      {row.up.map((c) => {
        const converges = c === row.lane || !row.down.some((d) => d.from === c);
        return <path key={`u${c}`} className={laneClass(c)} d={curve(laneX(c), 0, converges ? dot : laneX(c), mid)} />;
      })}
      {row.down.map((d) => (
        <path key={`d${d.from}-${d.to}`} className={laneClass(d.to)} d={curve(laneX(d.from), mid, laneX(d.to), ROW_H)} />
      ))}
      {head && <circle className={cx("gtree-halo", laneClass(row.lane))} cx={dot} cy={mid} r={DOT_R + 2.5} />}
      <circle className={cx("gtree-dot", laneClass(row.lane), row.state === "local" && "is-local")} cx={dot} cy={mid} r={DOT_R} />
    </svg>
  );
}

/** Lanes running straight down through a block between two rows (an open commit, the Pushed divider). */
function Rail({ cols, width }: { cols: number[]; width: number }) {
  return (
    <svg className="gtree-rail" width={width} aria-hidden="true">
      {cols.map((c) => (
        <line key={c} className={laneClass(c)} x1={laneX(c)} x2={laneX(c)} y1="0" y2="100%" />
      ))}
    </svg>
  );
}

const REF_ORDER: GitRefKind[] = ["head", "branch", "base", "remote", "tag"];
/** Chips shown on a row; the rest are counted. */
const MAX_REFS = 2;

/**
 * A commit's decorations, the checked-out branch first. A remote branch sitting on its local branch's commit
 * reads as one chip (the local one, marked in sync); the daemon's bare HEAD is left out when the checked-out
 * branch (a branch, or the base on the base page) is on the same commit: that chip takes the head style.
 */
function Refs({ refs, current }: { refs: GitGraphRow["refs"]; current: string | null }) {
  if (!refs.length) return null;
  const locals = new Set(refs.filter((r) => r.kind !== "remote" && r.kind !== "tag").map((r) => r.name));
  const synced = new Set(refs.filter((r) => r.kind === "remote" && locals.has(r.name.replace(/^[^/]+\//, ""))).map((r) => r.name.replace(/^[^/]+\//, "")));
  const isCurrent = (r: GitGraphRow["refs"][number]) => r.name === current && (r.kind === "branch" || r.kind === "base");
  const onCurrent = refs.some(isCurrent);
  const chips = refs
    .filter((r) => !(r.kind === "remote" && synced.has(r.name.replace(/^[^/]+\//, ""))) && !(r.name === "HEAD" && onCurrent))
    .map((r) => ({ ...r, kind: isCurrent(r) ? ("head" as const) : r.kind }))
    .sort((a, b) => REF_ORDER.indexOf(a.kind) - REF_ORDER.indexOf(b.kind));
  const shown = chips.slice(0, MAX_REFS);
  const rest = chips.slice(MAX_REFS);
  return (
    <span className="gtree-refs">
      {shown.map((r) => (
        <span key={`${r.kind}:${r.name}`} className={cx("gtree-ref", `gtree-ref--${r.kind}`)} title={synced.has(r.name) ? `${r.name}, in sync with its remote branch` : r.name}>
          <span className="gtree-ref__name">{r.name}</span>
          {synced.has(r.name) && <Icon name="globe" size={10} stroke={2.2} />}
        </span>
      ))}
      {rest.length > 0 && (
        <span className="gtree-ref gtree-ref--more" title={rest.map((r) => r.name).join("\n")}>
          +{rest.length}
        </span>
      )}
    </span>
  );
}

function GraphSkeleton() {
  return (
    <div className="gtree-skel" aria-hidden="true">
      <SkeletonText lines={2} />
      {Array.from({ length: 9 }, (_, i) => (
        <div key={i} className="gtree-skel__row">
          <Skeleton width={8} height={8} radius="50%" />
          <Skeleton width={46} height={9} />
          <Skeleton width={`${45 + ((i * 23) % 40)}%`} height={9} />
        </div>
      ))}
    </div>
  );
}

function NoCommits() {
  return (
    <EmptyState icon="git-commit" title="No commits to show" size="compact">
      This page has no branch, pull request or task worktree yet. Work on it in T3, and its commits show up here.
    </EmptyState>
  );
}

const LETTER: Record<ChangedFile["kind"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R", untracked: "?" };

// ---------------------------------------------------------------- an open commit

function CommitDetail({ slug, page, sha, width, rail }: { slug: string; page: Page; sha: string; width: number; rail: number[] }) {
  const res = useFetch(() => api.pageCommit(slug, page.id, sha), [slug, page.id, sha]);
  return (
    <div className="gtree-detail" style={{ paddingLeft: width + 4 }}>
      <Rail cols={rail} width={width} />
      {res.loading ? (
        <SkeletonText lines={4} />
      ) : res.error ? (
        <ErrorState title="Couldn't read the commit" error={res.error} onRetry={res.reload} size="compact" />
      ) : (
        <CommitBody slug={slug} page={page} commit={res.data!} />
      )}
    </div>
  );
}

function CommitBody({ slug, page, commit: c }: { slug: string; page: Page; commit: GitCommitDetail }) {
  const [file, setFile] = useState<string | null>(null);
  return (
    <>
      <p className="gtree-detail__subject">{c.subject}</p>
      {c.body.trim() && <p className="gtree-detail__body">{c.body.trim()}</p>}
      <p className="gtree-detail__meta">
        <span className="gtree-detail__author">{c.author}</span>
        <span>{formatDateTime(c.date)}</span>
        {c.state === "local" && <span className="gtree-detail__local">not pushed</span>}
      </p>
      <p className="gtree-detail__sha">
        <span className="mono" title={c.sha}>
          {c.sha}
        </span>
        <CopyButton text={c.sha} label="Copy sha" />
      </p>
      <h4 className="gtree-label">
        Files <span className="gtree-label__n">{c.files.length}</span>
      </h4>
      {c.files.length === 0 ? (
        <p className="gtree-clean">No file changes (an empty or merge commit).</p>
      ) : (
        <ul className="gtree-files">
          {c.files.map((f) => {
            const isOpen = file === f.path;
            return (
              <li key={f.path}>
                <div className="gtree-cfile-row">
                  <button type="button" className="gtree-cfile" aria-expanded={isOpen} onClick={() => setFile(isOpen ? null : f.path)}>
                    <span className={cx("gtree-st", `gtree-st--${f.kind}`)} title={f.kind}>
                      {LETTER[f.kind]}
                    </span>
                    <FilePath path={f.path} />
                    <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={12} className="gtree-cfile__chev" />
                  </button>
                  <IconButton
                    icon="code"
                    size="sm"
                    label={f.kind === "deleted" ? `${f.path} was deleted by this commit` : "Open the current file in the code viewer"}
                    disabled={f.kind === "deleted"}
                    onClick={() => openCode({ path: f.path })}
                  />
                </div>
                {isOpen && <CommitDiff slug={slug} page={page} sha={c.sha} path={f.path} />}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

/** One file's change in a commit: a compact unified diff, one line-number column. */
function CommitDiff({ slug, page, sha, path }: { slug: string; page: Page; sha: string; path: string }) {
  const res = useFetch(() => api.pageCommitDiff(slug, page.id, sha, path), [slug, page.id, sha, path]);
  const parsed = useMemo(() => (res.data && !res.data.binary ? (parseUnifiedDiff(res.data.diff)[0] ?? null) : null), [res.data]);
  if (res.loading) return <SkeletonText lines={3} className="gtree-diff__wait" />;
  if (res.error) return <ErrorState title="Couldn't read the diff" error={res.error} onRetry={res.reload} size="compact" />;
  if (res.data!.binary) return <p className="gtree-diff__note">Binary file: no text diff.</p>;
  if (!parsed || parsed.lines.length === 0) return <p className="gtree-diff__note">No content changes (a rename or a mode change).</p>;
  // The line numbers are the commit's: the current file opens there, and may have moved on since.
  return <DiffTable file={parsed} label={`Changes in ${path}`} numbers="one" className="gtree-diff" onLine={(line) => openCode({ path, line })} lineLabel={(n) => `Open the current file at line ${n}`} />;
}

// ---------------------------------------------------------------- files

/**
 * The Files tab: what the page's change touches and the code at its head (FilesBody, the work page's Files
 * sheet). Explore pages read the same way: their branch against the base.
 */
export function FilesSidePanel({ slug, page }: { slug: string; page: Page }) {
  return (
    <div className="side-panel side-files">
      <div className="side-panel__head">
        <div>
          <div className="side-panel__title">Files</div>
          <div className="side-panel__sub">
            {page.kind === "work" ? (
              "What this change touches, and its code"
            ) : page.branch ? (
              <>
                The code on <span className="mono">{page.branch}</span>
              </>
            ) : (
              "The code of this page"
            )}
          </div>
        </div>
      </div>
      {/* An explore page is no change against a base: it opens on its code. */}
      <FilesBody key={`${slug}/${page.id}`} slug={slug} page={page} initialTab={page.kind === "explore" ? "browse" : "changed"} />
    </div>
  );
}
