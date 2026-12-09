// The files of a work page, read from local git (any ref, checked out or not): Changed (base...head,
// grouped by status, each with its diff) and Browse (the head's tree, folders loaded as they open, a
// file's content). Open in editor and Reveal in Finder go through T3 (shell.openInEditor).
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChangedFile, FileDiff, Page, PageFiles, PageTree } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { Button, ButtonGroup, Callout, CodeBlock, CopyButton, DiffStat, DiffTable, EmptyState, ErrorState, Icon, IconButton, Menu, Sheet, SkeletonText, Spinner, Tabs, Tooltip, cx, isMac, parseUnifiedDiff, plural } from "../ui";
import { openCode } from "../code/store";
import { basename, dirname, editorLabel, ltr, useEditors, useFetch, type Editors, type Fetched } from "./data";
import "./work.css";

type Tab = "changed" | "browse";

/** The docked side panel (the board stays usable next to it). */
export function FilesPanel({ slug, page, open, onClose }: { slug: string; page: Page; open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title="Files" width={600} height="full" modal={false} className="work-files-sheet">
      <FilesBody slug={slug} page={page} />
    </Sheet>
  );
}

export function FilesBody({ slug, page, initialTab = "changed" }: { slug: string; page: Page; initialTab?: Tab }) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const editors = useEditors(slug, page);
  const files = useFetch(() => api.pageFiles(slug, page.id), [slug, page.id, page.updatedAt]);
  return (
    <div className="work-files">
      <Tabs<Tab>
        label="Files"
        value={tab}
        onChange={setTab}
        idPrefix="work-files"
        size="sm"
        className="work-files__tabs"
        items={[
          { id: "changed", label: "Changed", icon: "diff", count: files.data?.head ? files.data.files.length : null },
          { id: "browse", label: "Browse", icon: "folder" },
        ]}
      />
      <div id={`work-files-${tab}`} role="tabpanel" aria-labelledby={`work-files-tab-${tab}`} className="work-files__panel">
        {tab === "changed" ? <ChangedFiles slug={slug} page={page} files={files} editors={editors} /> : <Browse slug={slug} page={page} editors={editors} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- changed

const KIND_ORDER: ChangedFile["kind"][] = ["added", "modified", "renamed", "deleted", "untracked"];
const KIND: Record<ChangedFile["kind"], { letter: string; group: string }> = {
  added: { letter: "A", group: "Added" },
  modified: { letter: "M", group: "Modified" },
  renamed: { letter: "R", group: "Renamed" },
  deleted: { letter: "D", group: "Deleted" },
  untracked: { letter: "U", group: "New, not added to git" },
};
const WHERE: Record<Exclude<ChangedFile["where"], "committed">, string> = { staged: "Staged", unstaged: "Uncommitted", untracked: "Untracked" };

/** Diffs are read for the first files at once (for their +/−), a few at a time; the rest when opened. */
const PREFETCH = 40;
const PARALLEL = 4;

type DiffState = { status: "loading" } | { status: "ready"; diff: FileDiff; additions: number; deletions: number } | { status: "error"; error: string };

function useDiffs(slug: string, page: Page, files: ChangedFile[] | null) {
  const [diffs, setDiffs] = useState<Record<string, DiffState>>({});
  const started = useRef(new Set<string>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const load = async (path: string) => {
    if (started.current.has(path)) return;
    started.current.add(path);
    setDiffs((d) => ({ ...d, [path]: { status: "loading" } }));
    try {
      const diff = await api.pageFileDiff(slug, page.id, path);
      const parsed = parseUnifiedDiff(diff.diff)[0];
      if (alive.current) setDiffs((d) => ({ ...d, [path]: { status: "ready", diff, additions: parsed?.additions ?? 0, deletions: parsed?.deletions ?? 0 } }));
    } catch (err) {
      started.current.delete(path);
      if (alive.current) setDiffs((d) => ({ ...d, [path]: { status: "error", error: errorMessage(err) } }));
    }
  };
  // A new list (the page moved on): forget what was read and prefetch again.
  useEffect(() => {
    started.current = new Set();
    setDiffs({});
    if (!files) return;
    const queue = files.filter((f) => f.kind !== "deleted" || f.where === "committed").slice(0, PREFETCH).map((f) => f.path);
    const worker = async () => {
      for (let p = queue.shift(); p !== undefined && alive.current; p = queue.shift()) await load(p);
    };
    for (let i = 0; i < PARALLEL; i++) void worker();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files]);
  return { diffs, load };
}

function ChangedFiles({ slug, page, files, editors }: { slug: string; page: Page; files: Fetched<PageFiles>; editors: Editors }) {
  const list = files.data?.files ?? null;
  const { diffs, load } = useDiffs(slug, page, list);
  const [open, setOpen] = useState<string | null>(null);
  const groups = useMemo(() => KIND_ORDER.map((k) => ({ kind: k, files: (list ?? []).filter((f) => f.kind === k) })).filter((g) => g.files.length > 0), [list]);
  const totals = useMemo(() => Object.values(diffs).reduce((t, d) => (d.status === "ready" ? { add: t.add + d.additions, del: t.del + d.deletions } : t), { add: 0, del: 0 }), [diffs]);

  if (files.loading) return <div className="work-files__pad"><SkeletonText lines={6} /></div>;
  if (files.error) return <div className="work-files__pad"><ErrorState title="Couldn't list the changed files" error={files.error} onRetry={files.reload} size="compact" /></div>;
  const data = files.data!;
  if (!data.head) return <NoCode page={page} />;
  if (data.files.length === 0)
    return (
      <EmptyState icon="check-circle" title={`No changes against ${data.base}`} size="compact">
        <span className="mono">{data.head}</span> has nothing {data.base} lacks.
      </EmptyState>
    );

  return (
    <div className="work-changed">
      <p className="work-files__summary">
        <span className="mono">{data.head}</span> compared with <span className="mono">{data.base}</span> · {plural(data.files.length, "file")}
        {(totals.add > 0 || totals.del > 0) && <DiffStat additions={totals.add} deletions={totals.del} />}
      </p>
      {groups.map((g) => (
        <section key={g.kind} className="work-changed__group" aria-label={KIND[g.kind].group}>
          <h4 className="work-label">
            {KIND[g.kind].group} <span className="work-label__n">{g.files.length}</span>
          </h4>
          <ul className="work-file-list">
            {g.files.map((f) => {
              const d = diffs[f.path];
              const isOpen = open === f.path;
              return (
                <li key={`${f.where}:${f.path}`} className={cx("work-file", isOpen && "is-open")}>
                  <button
                    type="button"
                    className="work-file__row"
                    aria-expanded={isOpen}
                    onClick={() => {
                      setOpen(isOpen ? null : f.path);
                      if (!isOpen) void load(f.path);
                    }}
                  >
                    <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={13} className="work-file__chev" />
                    <span className={cx("work-file__kind", `work-file__kind--${f.kind}`)} title={f.kind}>
                      {KIND[f.kind].letter}
                    </span>
                    <span className="work-file__path" title={f.path}>
                      <span className="work-file__dir">{dirname(f.path)}</span>
                      <span className="work-file__name">{basename(f.path)}</span>
                    </span>
                    {f.where !== "committed" && <span className="work-file__where">{WHERE[f.where]}</span>}
                    {d?.status === "ready" && !d.diff.binary && <DiffStat additions={d.additions} deletions={d.deletions} className="work-file__stat" />}
                    {d?.status === "ready" && d.diff.binary && <span className="work-file__where">Binary</span>}
                  </button>
                  {isOpen && <FileDiffView path={f.path} kind={f.kind} state={d} editors={editors} onRetry={() => void load(f.path)} />}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

function FileDiffView({ path, kind, state, editors, onRetry }: { path: string; kind: ChangedFile["kind"]; state: DiffState | undefined; editors: Editors; onRetry: () => void }) {
  const parsed = useMemo(() => (state?.status === "ready" ? (parseUnifiedDiff(state.diff.diff)[0] ?? null) : null), [state]);
  const firstLine = parsed?.lines.find((l) => l.newNo !== null)?.newNo ?? undefined;
  return (
    <div className="work-diff">
      {kind !== "deleted" && (
        <div className="work-diff__bar">
          <Button size="sm" variant="primary" icon="code" onClick={() => openCode({ path, line: firstLine })} title="Open in the code viewer (edit and save)">
            Open
          </Button>
          <OpenActions editors={editors} path={path} line={firstLine} />
        </div>
      )}
      {!state || state.status === "loading" ? (
        <div className="work-files__pad">
          <SkeletonText lines={4} />
        </div>
      ) : state.status === "error" ? (
        <ErrorState title="Couldn't read the diff" error={state.error} onRetry={onRetry} size="compact" />
      ) : state.diff.binary ? (
        <p className="work-diff__note">Binary file: no text diff.</p>
      ) : !parsed || parsed.lines.length === 0 ? (
        <p className="work-diff__note">No content changes (a rename or a mode change).</p>
      ) : (
        <DiffTable file={parsed} label={`Changes in ${path}`} className="work-diff__table" onLine={(line) => openCode({ path, line })} lineLabel={(n) => `Open in the code viewer at line ${n}`} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- browse

type Dir = { status: "loading" } | { status: "ready"; entries: PageTree["entries"] } | { status: "error"; error: string };

function Browse({ slug, page, editors }: { slug: string; page: Page; editors: Editors }) {
  const root = useFetch(() => api.pageTree(slug, page.id), [slug, page.id, page.updatedAt]);
  const [dirs, setDirs] = useState<Record<string, Dir>>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [file, setFile] = useState<string | null>(null);
  useEffect(() => {
    setDirs({});
    setExpanded(new Set());
  }, [root.data]);

  const toggle = async (path: string) => {
    const next = new Set(expanded);
    if (next.has(path)) {
      next.delete(path);
      setExpanded(next);
      return;
    }
    next.add(path);
    setExpanded(next);
    if (dirs[path]?.status === "ready" || dirs[path]?.status === "loading") return;
    setDirs((d) => ({ ...d, [path]: { status: "loading" } }));
    try {
      const tree = await api.pageTree(slug, page.id, path);
      setDirs((d) => ({ ...d, [path]: { status: "ready", entries: tree.entries } }));
    } catch (err) {
      setDirs((d) => ({ ...d, [path]: { status: "error", error: errorMessage(err) } }));
    }
  };

  if (file) return <FileView slug={slug} page={page} path={file} editors={editors} onBack={() => setFile(null)} />;
  if (root.loading) return <div className="work-files__pad"><SkeletonText lines={8} /></div>;
  if (root.code === "no_head") return <NoCode page={page} />;
  if (root.error) return <div className="work-files__pad"><ErrorState title="Couldn't read the files" error={root.error} onRetry={root.reload} size="compact" /></div>;

  const rows = (entries: PageTree["entries"], depth: number): ReactNode[] =>
    entries.flatMap((e) => {
      const name = basename(e.path);
      // A file's icon lines up with its sibling folders' icons (after their chevron).
      const pad = { paddingLeft: 8 + depth * 16 };
      if (e.type === "file")
        return [
          <li key={e.path}>
            <button type="button" className="work-tree__row" style={{ paddingLeft: 27 + depth * 16 }} onClick={() => setFile(e.path)} title={e.path}>
              <Icon name="file" size={14} className="work-tree__icon" />
              <span className="work-tree__name">{name}</span>
              {e.size !== null && <span className="work-tree__size">{formatSize(e.size)}</span>}
            </button>
          </li>,
        ];
      const isOpen = expanded.has(e.path);
      const d = dirs[e.path];
      return [
        <li key={e.path}>
          <button type="button" className="work-tree__row work-tree__row--dir" style={pad} aria-expanded={isOpen} onClick={() => void toggle(e.path)}>
            <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={13} className="work-tree__chev" />
            <Icon name="folder" size={14} className="work-tree__icon" />
            <span className="work-tree__name">{name}</span>
            {isOpen && d?.status === "loading" && <Spinner size={12} />}
          </button>
        </li>,
        ...(isOpen && d?.status === "error"
          ? [
              <li key={`${e.path}/!`} className="work-tree__err" style={{ paddingLeft: 24 + depth * 16 }}>
                {d.error}
              </li>,
            ]
          : []),
        ...(isOpen && d?.status === "ready" ? (d.entries.length ? rows(d.entries, depth + 1) : [<li key={`${e.path}/-`} className="work-tree__empty" style={{ paddingLeft: 24 + depth * 16 }}>Empty</li>]) : []),
      ];
    });

  return (
    <div className="work-browse">
      <p className="work-files__summary">
        <span className="mono">{root.data!.ref}</span>
      </p>
      <ul className="work-tree" aria-label="Files">
        {rows(root.data!.entries, 0)}
      </ul>
    </div>
  );
}

function FileView({ slug, page, path, editors, onBack }: { slug: string; page: Page; path: string; editors: Editors; onBack: () => void }) {
  const res = useFetch(() => api.pageFile(slug, page.id, path), [slug, page.id, path]);
  const f = res.data;
  return (
    <div className="work-fileview">
      <div className="work-fileview__bar">
        <Button size="sm" variant="ghost" icon="chevron-left" onClick={onBack}>
          Files
        </Button>
        <span className="work-fileview__path mono" title={path}>
          {ltr(path)}
        </span>
        <CopyButton text={path} label="Copy path" />
        <Button size="sm" variant="primary" icon="code" onClick={() => openCode({ path })} title="Open in the code viewer (edit and save)">
          Open
        </Button>
        <OpenActions editors={editors} path={path} />
      </div>
      {res.loading ? (
        <div className="work-files__pad">
          <SkeletonText lines={10} />
        </div>
      ) : res.error ? (
        <ErrorState title={`Couldn't read ${basename(path)}`} error={res.error} onRetry={res.reload} size="compact" />
      ) : f!.binary ? (
        <EmptyState icon="image" title="Binary file" size="compact">
          It can't be shown as text. Open it in your editor or reveal it in {isMac ? "Finder" : "the file manager"}.
        </EmptyState>
      ) : (
        <>
          {f!.truncated && (
            <Callout tone="info" icon="info" title="Showing the first 512 KB" className="work-fileview__cut">
              The file is larger: open it in your editor for the rest.
            </Callout>
          )}
          <CodeBlock code={f!.content} title={`${plural(f!.content.split("\n").length, "line")}${f!.truncated ? " shown" : ""}`} className="work-fileview__code" />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- shared

/** Open in <editor> (with a picker when T3 lists several) and Reveal in Finder. */
function OpenActions({ editors, path, line }: { editors: Editors; path: string; line?: number }) {
  const [busy, setBusy] = useState<"open" | "reveal" | null>(null);
  const list = editors.list;
  const reveal = isMac ? "Reveal in Finder" : "Show in file manager";
  const open = async (opts: { reveal?: boolean }) => {
    setBusy(opts.reveal ? "reveal" : "open");
    await editors.open(path, { line, reveal: opts.reveal });
    setBusy(null);
  };
  return (
    <div className="work-open">
      {list && list.length === 0 ? (
        <Tooltip label="T3 lists no editors: connect T3, or install one it supports">
          <span tabIndex={0}>
            <Button size="sm" icon="code" disabled>
              Open in editor
            </Button>
          </span>
        </Tooltip>
      ) : (
        <ButtonGroup label="Open in editor">
          <Button size="sm" icon="code" loading={busy === "open"} disabled={!editors.current} onClick={() => void open({})}>
            {editors.current ? `Open in ${editorLabel(editors.current)}` : "Open in editor"}
            {line ? <span className="work-open__line">:{line}</span> : null}
          </Button>
          {list && list.length > 1 && (
            <Menu
              label="Choose the editor"
              placement="bottom-end"
              width={220}
              items={list.map((id) => ({ id, label: editorLabel(id), checked: id === editors.current, onSelect: () => editors.pick(id) }))}
              trigger={(p) => <IconButton {...p} icon="chevron-down" label="Choose the editor" variant="secondary" size="sm" tooltip={false} />}
            />
          )}
        </ButtonGroup>
      )}
      {editors.canReveal && (
        <Button size="sm" variant="ghost" icon="folder" loading={busy === "reveal"} onClick={() => void open({ reveal: true })}>
          {reveal}
        </Button>
      )}
    </div>
  );
}

function NoCode({ page }: { page: Page }) {
  return (
    <EmptyState icon="git-branch" title="No code to show yet" size="compact">
      {page.pr
        ? `PR #${page.pr.number}'s head isn't fetched yet: use Git → Fetch.`
        : "This page has no branch, pull request or thread worktree yet. Work on it in T3, and its files show up here."}
    </EmptyState>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
