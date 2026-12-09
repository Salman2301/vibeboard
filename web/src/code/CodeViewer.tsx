// The code viewer and editor: a full-screen layer of the board (owner only), opened through ?code=<path>&line=<n>
// (web/src/code/store.ts openCode) from the Files panel, a diff line, the Git panel, the inspector's Code action,
// an Alt-click on an element or a component's source. It reads the page's checkout's working tree (GET …/code),
// edits in CodeMirror (loaded on demand: cm.ts is its own chunk) and saves with compare-and-swap (PUT …/code with
// the hash it read): when the file moved on disk it offers Reload, Overwrite or Compare. Read-only checkouts
// (a task's worktree, vibeboard's page worktrees) and binary or cut files open read-only, with the reason. After a
// save it says which screens use the file and recaptures just those (or says the daemon already does, with
// settings git.recaptureOnSave). ?codefind=<Name> lists where a component is defined when a map had no source.
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { CodeFile, CodeHit, CodeSaved, Page } from "../../../src/shared/types";
import { api, ApiError, errorMessage } from "../api";
import { gitApi } from "../api/git";
import { setQuery } from "../router";
import { useShortcut } from "../shell/shortcuts";
import { Badge, Button, ConfirmDialog, Dialog, DiffTable, EmptyState, ErrorState, Icon, IconButton, Portal, Spinner, cx, plural, toast, useFocusTrap, useLayer, usePresence } from "../ui";
import type { Crumb } from "../board/components";
import type { EditorHandle } from "./cm";
import { findConflicts } from "./conflicts";
import { editorLanguage } from "./lang";
import { foldContext, lineDiff, parseSource, pathSegments } from "./source";
import { closeCode, findCode, openCode, useCodeStore } from "./store";
import "./code.css";

type CmModule = typeof import("./cm");
let cmOnce: Promise<CmModule> | null = null;
/** The CodeMirror chunk, loaded once, on first use. */
function loadCm(): Promise<CmModule> {
  cmOnce ??= import("./cm").catch((err) => {
    cmOnce = null;
    throw err;
  });
  return cmOnce;
}

export interface CodeViewerProps {
  slug: string;
  page: Page;
  /** ?code: the file; null with `find`. */
  path: string | null;
  line: number | null;
  /** ?codefind: list the definitions of this component. */
  find: string | null;
  /** ?codetask: read the file from this thread's worktree, read-only (a try's diff). */
  task?: string | null;
}

export function CodeViewer(props: CodeViewerProps) {
  const [mounted, state] = usePresence(true, 160);
  const panelRef = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorHandle | null>(null);
  // A request to leave (close, another file) while there are unsaved edits: confirmed first.
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const guard = (go: () => void) => (editor.current?.dirty() ? setLeaving(() => go) : go());
  useFocusTrap(panelRef, mounted, { autoFocus: false, restore: true });
  // Esc closes the editor's search panel first (the layer sees the key before CodeMirror does), then the viewer.
  useLayer(true, { modal: true, onEscape: leaving ? () => setLeaving(null) : () => (editor.current?.closePanels() ? undefined : guard(closeCode)) });
  useEffect(() => {
    if (!mounted) return;
    const t = requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(t);
  }, [mounted]);
  // Leaving the board with unsaved edits (reload, closing the tab) asks the browser's own question.
  useEffect(() => {
    const onBefore = (e: BeforeUnloadEvent) => {
      if (editor.current?.dirty()) e.preventDefault();
    };
    window.addEventListener("beforeunload", onBefore);
    return () => window.removeEventListener("beforeunload", onBefore);
  }, []);

  if (!mounted) return null;
  return (
    <Portal>
      <div className="cv-scrim" data-state={state} onClick={() => guard(closeCode)} />
      <div ref={panelRef} className="cv" data-state={state} role="dialog" aria-modal="true" aria-label={props.path ? `Code of ${props.path}` : `Where ${props.find} is defined`} tabIndex={-1}>
        {props.path ? (
          <FileView key={`${props.task ?? ""}:${props.path}`} {...props} path={props.path} editor={editor} guard={guard} />
        ) : (
          <FindView slug={props.slug} page={props.page} name={props.find ?? ""} />
        )}
      </div>
      <ConfirmDialog
        open={!!leaving}
        onClose={() => setLeaving(null)}
        danger
        title="Discard unsaved edits?"
        confirmLabel="Discard"
        onConfirm={() => {
          const go = leaving;
          setLeaving(null);
          editor.current?.markSaved();
          go?.();
        }}
      >
        The changes you made in this file are not saved. Save them first (⌘S) to keep them.
      </ConfirmDialog>
    </Portal>
  );
}

// ---------------------------------------------------------------- a file

interface Saved {
  result: CodeSaved;
  /** The recapture this bar started (runs queued). */
  recapturing: boolean;
}

function FileView({ slug, page, path, line, task, editor, guard }: CodeViewerProps & { path: string; editor: RefObject<EditorHandle | null>; guard: (go: () => void) => void }) {
  const intent = useCodeStore((s) => (s.intent && s.intent.path === path ? s.intent : null));
  const trail = intent?.trail ?? NO_TRAIL;
  const [file, setFile] = useState<CodeFile | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);
  const [cm, setCm] = useState<CmModule | null>(null);
  const [cmError, setCmError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [conflict, setConflict] = useState<{ hash: string | null } | null>(null);
  const [comparing, setComparing] = useState<string | null>(null);
  const [target, setTarget] = useState<number | null>(line);
  const [located, setLocated] = useState<boolean | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const hash = useRef<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  // Conflict blocks left in the text; hadConflicts: the file opened with markers in it (it is a file to resolve).
  const [conflicts, setConflicts] = useState(0);
  const [hadConflicts, setHadConflicts] = useState(false);
  // The checkout's conflicted files, to walk through them ("1 of 3 conflicted").
  const [conflicted, setConflicted] = useState<string[] | null>(null);

  useEffect(() => {
    let alive = true;
    loadCm().then(
      (m) => alive && setCm(m),
      (e) => alive && setCmError(errorMessage(e)),
    );
    return () => {
      alive = false;
    };
  }, []);

  // Locate first when asked (an approximate site, a component's definition), then read the file.
  useEffect(() => {
    let alive = true;
    setFile(null);
    setError(null);
    (async () => {
      let at = line;
      if (intent?.locate && !task) {
        try {
          const loc = await api.locatePageCode(slug, page.id, { path, line: line ?? undefined, name: intent.name ?? undefined, approx: intent.approx || undefined });
          if (!alive) return;
          at = loc.line;
          setLocated(loc.exact);
          if (loc.path !== path) {
            // The daemon found the file under another path (a monorepo prefix): open that one.
            useCodeStore.setState({ intent: { ...intent, path: loc.path, line: loc.line, locate: false } });
            setQuery({ code: loc.path, line: loc.line });
            return;
          }
          if (loc.line !== line) setQuery({ line: loc.line });
        } catch {
          // Not found by locate: read the path as given (the read says what is wrong).
        }
      }
      try {
        const f = task ? await gitApi.taskCode(task, path) : await api.pageCode(slug, page.id, path);
        if (!alive) return;
        hash.current = f.hash;
        setTarget(at);
        setFile(f);
      } catch (e) {
        if (alive) setError({ message: errorMessage(e), code: e instanceof ApiError ? e.code : undefined });
      }
    })();
    return () => {
      alive = false;
    };
    // The intent is read once per open; a later locate result replaces the path (and remounts).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, page.id, path, task, reloadKey]);

  const readOnly = !file || !file.writable;
  // The editor: created once the file and the CodeMirror chunk are both here.
  useEffect(() => {
    if (!cm || !file || !host.current || file.binary) return;
    const handle = cm.createEditor(host.current, {
      doc: file.content,
      language: editorLanguage(file.language),
      readOnly,
      line: target,
      onChange: () => {
        setDirty(handle.dirty());
        setConflicts(handle.conflicts());
      },
      onSave: () => void saveRef.current(false),
    });
    editor.current = handle;
    setDirty(false);
    setConflicts(handle.conflicts());
    setHadConflicts(findConflicts(file.content).length > 0);
    return () => {
      handle.destroy();
      if (editor.current === handle) editor.current = null;
    };
    // A new file (or reload) makes a new editor; the line moves without one (below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cm, file]);
  useEffect(() => {
    if (line && editor.current) editor.current.goToLine(line);
  }, [line]);

  const save = async (force: boolean): Promise<boolean> => {
    const ed = editor.current;
    if (!file || !ed || readOnly || saving) return false;
    if (!force && !ed.dirty()) return true;
    const content = ed.text();
    setSaving(true);
    try {
      const result = await api.savePageCode(slug, page.id, { path, content, base: hash.current, force: force || undefined });
      hash.current = result.hash;
      // Only what was sent is saved: typing during the request stays unsaved.
      if (ed.text() === content) ed.markSaved();
      setDirty(ed.dirty());
      setConflict(null);
      setComparing(null);
      setSaved({ result, recapturing: result.runIds.length > 0 });
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.code === "file_changed") setConflict({ hash: typeof e.details?.hash === "string" ? e.details.hash : null });
      else toast.error("Couldn't save the file", e);
      return false;
    } finally {
      setSaving(false);
    }
  };

  // The checkout's conflicted files and what ours and theirs are called, while this file has markers to settle.
  const loadConflicted = () => {
    if (task) return;
    api.pageGitStatus(slug, page.id).then(
      (st) => {
        setConflicted(st.files.filter((f) => f.conflicted).map((f) => f.path));
        editor.current?.setSides(st.conflictSides ?? null);
      },
      () => undefined,
    );
  };
  useEffect(() => {
    if (hadConflicts) loadConflicted();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hadConflicts, file, cm]);
  const markResolved = async () => {
    const ed = editor.current;
    if (!ed || ed.conflicts() > 0) return;
    if (ed.dirty() && !(await save(false))) return;
    try {
      await api.pageGitStage(slug, page.id, { paths: [path] });
      toast.success(`${pathSegments(path).at(-1) ?? path} is marked resolved`);
      loadConflicted();
    } catch (e) {
      toast.error("Couldn't mark the file resolved", e);
    }
  };
  const others = (conflicted ?? []).filter((p) => p !== path);
  const position = conflicted ? conflicted.indexOf(path) : -1;
  const saveRef = useRef(save);
  saveRef.current = save;
  useShortcut("mod+s", (e) => {
    e.preventDefault();
    void saveRef.current(false);
  }, { description: "Save the file", group: "Editor", allowInInput: true, allowInLayer: true });

  const reload = () => {
    editor.current?.markSaved();
    setConflict(null);
    setComparing(null);
    setSaved(null);
    setReloadKey((k) => k + 1);
  };

  const compare = async () => {
    try {
      const disk = await api.pageCode(slug, page.id, path);
      setComparing(disk.content);
    } catch (e) {
      toast.error("Couldn't read the file on disk", e);
    }
  };

  const openCrumb = (c: Crumb) =>
    guard(() => {
      const site = c.site ? parseSource(c.site) : null;
      if (site) openCode({ path: site.path, line: site.line, name: c.name, approx: c.approx, locate: true, trail });
      else findCode(c.name, trail);
    });

  return (
    <>
      <header className="cv__head">
        <div className="cv__titles">
          <nav className="cv__path" aria-label="File">
            {pathSegments(path).map((seg, i, all) => (
              <span key={i} className={cx("cv__seg", i === all.length - 1 && "cv__seg--file")}>
                {seg}
                {i < all.length - 1 && <span className="cv__sep">/</span>}
              </span>
            ))}
            {dirty && <span className="cv__dirty" title="Unsaved edits" aria-label="Unsaved edits" />}
          </nav>
          {trail.length > 0 && (
            <nav className="cv__trail" aria-label="Components">
              {trail.map((c, i) => (
                <span key={`${c.name}-${i}`} className="cv__crumb">
                  {i > 0 && <Icon name="chevron-right" size={11} />}
                  <button type="button" className={cx("cv__crumb-btn", c.lib && "is-lib", i === trail.length - 1 && "is-inner")} title={c.site ? `${c.site}${c.approx ? " (approximate)" : ""}` : "No source recorded: search the code"} onClick={() => openCrumb(c)}>
                    {c.name}
                  </button>
                </span>
              ))}
            </nav>
          )}
        </div>
        <div className="cv__meta">
          {file && <Badge tone={file.writable ? "neutral" : "stale"} title={file.reason ?? undefined}>{file.checkout.label}{file.writable ? "" : " · read-only"}</Badge>}
          {hadConflicts && (
            <>
              <Badge tone={conflicts ? "needs" : "done"}>{conflicts ? `${plural(conflicts, "conflict")} left` : "No conflicts left"}</Badge>
              {conflicts > 1 && (
                <>
                  <IconButton icon="chevron-up" label="Previous conflict (⌥↑)" size="sm" onClick={() => editor.current?.nextConflict(-1)} />
                  <IconButton icon="chevron-down" label="Next conflict (⌥↓)" size="sm" onClick={() => editor.current?.nextConflict(1)} />
                </>
              )}
              {conflicted && (position >= 0 || others.length > 0) && (
                <span className="cv__walk">
                  {position >= 0 ? `${position + 1} of ${conflicted.length} conflicted` : `${conflicted.length} conflicted`}
                  {others.length > 0 && (
                    <>
                      {" · "}
                      <button type="button" className="cv__walk-btn" onClick={() => guard(() => openCode({ path: others[(position >= 0 ? position : 0) % others.length] ?? others[0]! }))}>
                        Next file
                      </button>
                    </>
                  )}
                </span>
              )}
            </>
          )}
          {located === false && <Badge tone="needs" title="The line comes from the capture and could not be confirmed in the file">≈ line</Badge>}
        </div>
        <div className="cv__actions">
          {!task && <IconButton icon="external" label="Open in your editor" size="sm" onClick={() => void api.openInEditor(slug, { page: page.id, path, line: line ?? undefined }).catch((e) => toast.error("Couldn't open the editor", e))} />}
          {hadConflicts && !readOnly && (
            <Button size="sm" variant="primary" icon="check" disabled={conflicts > 0} loading={saving} onClick={() => void markResolved()} title={conflicts > 0 ? `${plural(conflicts, "conflict")} left: keep a side for each first` : "Save the file and stage it (git add)"}>
              Save and mark resolved
            </Button>
          )}
          {!task && (
            <Button size="sm" variant={hadConflicts ? "ghost" : "primary"} icon="check" disabled={readOnly || !dirty} loading={saving && !hadConflicts} onClick={() => void save(false)} title={readOnly ? (file?.reason ?? "Read-only") : "Save (⌘S)"}>
              Save
            </Button>
          )}
          <IconButton icon="x" label="Close (Esc)" size="sm" onClick={() => guard(closeCode)} />
        </div>
      </header>
      {file && !file.writable && file.reason && (
        <p className="cv__note" role="note">
          <Icon name="lock" size={13} /> {file.reason}
        </p>
      )}
      {saved && <SavedBar slug={slug} page={page} saved={saved} onRecapture={() => setSaved({ ...saved, recapturing: true })} onClose={() => setSaved(null)} />}
      <div className="cv__body">
        {error ? (
          <ErrorState title={error.code === "not_found" ? "No such file in this checkout" : "Couldn't open the file"} error={error.message} onRetry={() => setReloadKey((k) => k + 1)} />
        ) : cmError ? (
          <ErrorState title="Couldn't load the editor" error={cmError} />
        ) : !file || !cm ? (
          <div className="cv__wait">
            <Spinner label="Opening the file" />
          </div>
        ) : file.binary ? (
          <EmptyState icon="file" title="Binary file">
            This file is not text, so the viewer cannot show it.
          </EmptyState>
        ) : (
          <>
            {file.truncated && (
              <p className="cv__note" role="note">
                <Icon name="info" size={13} /> Only the first 512 KB of this {Math.round(file.size / 1024)} KB file is shown, read-only.
              </p>
            )}
            <div ref={host} className="cv__editor" />
          </>
        )}
      </div>
      <Dialog
        open={!!conflict}
        onClose={() => setConflict(null)}
        title="The file changed on disk"
        description={`${path} was changed outside the board since you opened it${conflict?.hash === null ? " (it was deleted)" : ""}.`}
        size={comparing !== null ? "lg" : "md"}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConflict(null)}>
              Keep editing
            </Button>
            {comparing === null && conflict?.hash !== null && (
              <Button icon="diff" onClick={() => void compare()}>
                Compare
              </Button>
            )}
            <Button onClick={reload}>Reload (drop my edits)</Button>
            <Button variant="danger" loading={saving} onClick={() => void save(true)}>
              Overwrite
            </Button>
          </>
        }
      >
        {comparing !== null ? <Compare disk={comparing} mine={editor.current?.text() ?? ""} path={path} /> : <p>Reload shows what is on disk now and drops your edits. Overwrite saves your version over it.</p>}
      </Dialog>
    </>
  );
}

/** Disk (before) → mine (after), changed lines with context. */
function Compare({ disk, mine, path }: { disk: string; mine: string; path: string }) {
  const lines = useMemo(() => lineDiff(disk, mine), [disk, mine]);
  if (!lines) return <p>The files are too large to compare here: open both in your editor.</p>;
  const folded = foldContext(lines);
  if (!folded.length) return <p>Your version and the file on disk are the same.</p>;
  return (
    <div className="cv__compare">
      <p className="cv__compare-legend">
        <span className="diff__line--del">− on disk</span> <span className="diff__line--add">+ yours</span>
      </p>
      <DiffTable file={{ lines: folded }} label={`Disk vs your edits of ${path}`} />
    </div>
  );
}

// ---------------------------------------------------------------- after a save

function SavedBar({ slug, page, saved, onRecapture, onClose }: { slug: string; page: Page; saved: Saved; onRecapture: () => void; onClose: () => void }) {
  const { result } = saved;
  const [busy, setBusy] = useState(false);
  const n = result.screens.length;
  const scope = result.precision === "app" ? `every screen of its app (${n})` : plural(n, "screen");
  const recapture = async () => {
    setBusy(true);
    try {
      if (page.base) await api.capture(slug, { screenIds: result.screens, uncommitted: true });
      else await api.capturePage(slug, page.id, { screenIds: result.screens });
      onRecapture();
      toast.success(`Recapturing ${plural(n, "screen")}`);
    } catch (e) {
      toast.error("Couldn't start the recapture", e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="cv__saved" role="status">
      <Icon name="check-circle" size={14} />
      <span className="cv__saved-text">
        {result.created ? "Created." : "Saved."}{" "}
        {n === 0
          ? "No screen's inputs include this file."
          : saved.recapturing
            ? `Recapturing ${scope}: the board shows the new screenshots as they come.`
            : `${scope[0].toUpperCase()}${scope.slice(1)} ${n === 1 ? "uses" : "use"} this file.`}
        {result.recaptureError && ` ${result.recaptureError}`}
        {result.tainting && " A capture running on this checkout will be marked tainted: recapture after it."}
      </span>
      {n > 0 && !saved.recapturing && (
        <Button size="sm" icon="refresh" loading={busy} onClick={() => void recapture()}>
          Recapture {plural(n, "screen")}
        </Button>
      )}
      <IconButton icon="x" label="Dismiss" size="sm" onClick={onClose} />
    </div>
  );
}

// ---------------------------------------------------------------- where is a component defined

const NO_TRAIL: Crumb[] = [];

function FindView({ slug, page, name }: { slug: string; page: Page; name: string }) {
  const trail = useCodeStore((s) => (s.intent && s.intent.name === name ? s.intent.trail : NO_TRAIL));
  const [hits, setHits] = useState<CodeHit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setHits(null);
    setError(null);
    api.findPageCode(slug, page.id, name).then(
      (h) => {
        if (!alive) return;
        // One definition: open it straight away.
        if (h.length === 1) openCode({ path: h[0].path, line: h[0].line, name, trail });
        else setHits(h);
      },
      (e) => alive && setError(errorMessage(e)),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, page.id, name]);
  return (
    <>
      <header className="cv__head">
        <div className="cv__titles">
          <h2 className="cv__find-title">
            Where <span className="mono">{name}</span> is defined
          </h2>
          <p className="cv__find-sub">The capture recorded no source for this component, so the code was searched for it.</p>
        </div>
        <div className="cv__actions">
          <IconButton icon="x" label="Close (Esc)" size="sm" onClick={closeCode} />
        </div>
      </header>
      <div className="cv__body cv__body--list">
        {error ? (
          <ErrorState title="Couldn't search the code" error={error} />
        ) : !hits ? (
          <div className="cv__wait">
            <Spinner label="Searching" />
          </div>
        ) : hits.length === 0 ? (
          <EmptyState icon="search" title={`No definition of ${name} found`}>
            It may come from a library, be defined under another name, or the build minified its name.
          </EmptyState>
        ) : (
          <ul className="cv__hits">
            {hits.map((h) => (
              <li key={`${h.path}:${h.line}`}>
                <button type="button" className="cv__hit" onClick={() => openCode({ path: h.path, line: h.line, name, trail })}>
                  <span className="cv__hit-path mono">
                    {h.path}:{h.line}
                  </span>
                  <span className="cv__hit-text mono">{h.text}</span>
                  {h.kind === "export" && <Badge size="sm">re-export</Badge>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
