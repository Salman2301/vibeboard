// ⌘K / Ctrl+K: jump to a project, a page or a screen of the current project, a thread (#n), a settings
// section, or run an action (Capture all, New flow, New page, Toggle theme…).
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { api } from "../api";
import { initAsk, openAsk } from "../board/askStore";
import { SETTINGS_SECTIONS, navigate, paths, routeBoardPath, routeProject, useRoute } from "../router";
import { action, getState, loadBoard, loadPages, loadTasks, toggleTheme, useAppStore, useProjects, useViewer } from "../state";
import { Icon, Kbd, Monogram, Portal, cx, toast, useFocusTrap, useLayer, usePresence, type IconName } from "../ui";
import { taskStateMeta } from "../ui/Badge";
import { closePalette, openNewPage, openShortcuts, useShell } from "./shellStore";

interface Cmd {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  keywords?: string;
  icon?: IconName;
  leading?: ReactNode;
  shortcut?: string;
  /** Return "keep" to keep the palette open (e.g. switching mode). */
  run: () => void | "keep";
}

const GROUP_ORDER = ["Jump to", "Actions", "Pages", "Projects", "Screens", "Threads", "Go to", "Settings"];

/** Subsequence fuzzy score: higher is better, -1 when it does not match. */
function score(q: string, text: string): number {
  if (!q) return 0;
  const t = text.toLowerCase();
  const i = t.indexOf(q);
  if (i === 0) return 1000 - t.length;
  if (i > 0) return (t[i - 1] === " " || t[i - 1] === "-" || t[i - 1] === "/" ? 800 : 600) - i - t.length / 10;
  let ti = 0;
  let s = 0;
  let streak = 0;
  for (const ch of q) {
    const j = t.indexOf(ch, ti);
    if (j < 0) return -1;
    streak = j === ti ? streak + 1 : 0;
    s += 10 + streak * 5 - (j - ti);
    ti = j + 1;
  }
  return Math.max(1, s);
}

export function CommandPalette() {
  const { open, mode, query: initialQuery } = useShell((s) => s.palette);
  const [mounted, state] = usePresence(open, 140);
  const ref = useRef<HTMLDivElement>(null);
  useLayer(open, { modal: true, onEscape: closePalette });
  useFocusTrap(ref, open && mounted);
  if (!mounted) return null;
  return (
    <Portal>
      <div className="overlay overlay--palette" data-state={state} data-layer="">
        <div className="overlay__scrim" onClick={closePalette} aria-hidden="true" />
        <div ref={ref} className="palette" role="dialog" aria-modal="true" aria-label="Command palette">
          {mode === "new-flow" ? <NewFlowPrompt /> : <PaletteMain initialQuery={initialQuery} />}
        </div>
      </div>
    </Portal>
  );
}

function PaletteMain({ initialQuery }: { initialQuery: string }) {
  const [q, setQ] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const listId = useId();
  const route = useRoute();
  const slug = routeProject(route);
  const viewer = useViewer();
  const owner = viewer?.role === "owner";
  const { data: projects } = useProjects();
  // Screens are project-wide: the working board lists them all, whichever page is open.
  const board = useAppStore((s) => (slug ? s.boards[slug] : undefined));
  const pages = useAppStore((s) => (slug ? s.pages[slug] : undefined));
  const tasksMap = useAppStore((s) => s.tasks);
  const project = projects?.find((p) => p.slug === slug) ?? null;
  const listRef = useRef<HTMLDivElement>(null);

  // Screens and tasks of the current project come from the store; load them if needed.
  useEffect(() => {
    if (!slug) return;
    const s = getState();
    if (!s.boards[slug]) void loadBoard(slug);
    if (!s.pages[slug]) void loadPages(slug);
    if (!s.loads[`tasks:${slug}`] || s.loads[`tasks:${slug}`].status === "idle") void loadTasks(slug);
  }, [slug]);

  const commands = useMemo<Cmd[]>(() => {
    const out: Cmd[] = [];
    const tasks = project ? Object.values(tasksMap).filter((t) => t.projectId === project.id).sort((a, b) => b.number - a.number) : [];
    const num = /^#?(\d+)$/.exec(q.trim());
    if (num && slug) {
      const n = Number(num[1]);
      const t = tasks.find((x) => x.number === n);
      out.push({ id: `jump-task-${n}`, group: "Jump to", title: t ? `Thread #${n}: ${t.title}` : `Thread #${n}`, subtitle: t ? taskStateMeta(t.state, t.kind).label : undefined, icon: "sparkle", keywords: q, run: () => navigate(paths.task(slug, n)) });
      out.push({ id: `jump-comment-${n}`, group: "Jump to", title: `Comment #${n}`, icon: "comment", keywords: q, run: () => navigate(routeBoardPath(route, { comment: n }) ?? paths.board(slug, { comment: n })) });
    }
    if (slug && owner) {
      out.push(
        {
          id: "capture",
          group: "Actions",
          title: "Capture app",
          subtitle: `Run every flow of ${project?.name ?? slug} now`,
          icon: "refresh",
          keywords: "recapture run flows screenshot",
          run: () => {
            void action(() => api.capture(slug), { success: "Capture queued", error: "Couldn't start the capture" });
          },
        },
        {
          id: "capture-uncommitted",
          group: "Actions",
          title: "Capture uncommitted changes",
          subtitle: "Recapture screens made stale by your edits",
          icon: "git-commit",
          keywords: "stale dirty working tree",
          run: () => {
            void action(() => api.capture(slug, { uncommitted: true }), { success: "Capture of uncommitted changes queued", error: "Couldn't start the capture" });
          },
        },
        {
          id: "ask",
          group: "Actions",
          title: "Start a thread…",
          subtitle: "Ask T3 to change, fix or build something; attach screens, flows and threads",
          icon: "sparkle",
          shortcut: "t",
          keywords: "ask t3 task thread agent prompt new heal fix",
          run: () => {
            initAsk(slug);
            openAsk();
            navigate(paths.board(slug));
          },
        },
        {
          id: "capture-all",
          group: "Actions",
          title: "Capture all",
          subtitle: "Run every existing flow and fill the board",
          icon: "play",
          keywords: "explore run all flows",
          run: () => {
            void action(() => api.explore(slug), { success: "Capture all: flows queued", error: "Couldn't start the capture" });
          },
        },
        {
          id: "new-explore-page",
          group: "Actions",
          title: "New explore page…",
          subtitle: "A board for an environment branch (staging, production…)",
          icon: "compass",
          keywords: "page environment branch staging production",
          run: () => openNewPage("explore"),
        },
        {
          id: "new-work-page",
          group: "Actions",
          title: "New issue or PR page…",
          subtitle: "A board for one change: only the screens it touches",
          icon: "pull-request",
          keywords: "page issue pull request pr work change",
          run: () => openNewPage("work"),
        },
        {
          id: "new-flow",
          group: "Actions",
          title: "New flow…",
          subtitle: "Describe a screen or a journey; T3 writes a flow per screen",
          icon: "wand",
          keywords: "add lane journey screen e2e",
          run: () => {
            useShell.setState((s) => ({ palette: { ...s.palette, mode: "new-flow" } }));
            return "keep";
          },
        },
      );
    }
    out.push(
      { id: "theme", group: "Actions", title: "Toggle theme", subtitle: "Light ↔ dark", icon: "sun-moon", keywords: "dark light mode appearance", run: () => toggleTheme() },
      { id: "shortcuts", group: "Actions", title: "Keyboard shortcuts", icon: "keyboard", shortcut: "?", keywords: "help keys", run: () => openShortcuts() },
    );
    for (const p of projects ?? []) {
      out.push({
        id: `project-${p.id}`,
        group: "Projects",
        title: p.name,
        subtitle: [p.branch, `${p.screens} screens`, p.tasksReview ? `${p.tasksReview} to review` : null].filter(Boolean).join(" · "),
        leading: <Monogram name={p.name} color={p.color} size={22} />,
        keywords: `${p.slug} project board`,
        run: () => navigate(paths.board(p.slug)),
      });
    }
    if (slug)
      for (const p of (pages ?? []).filter((x) => !x.archivedAt)) {
        out.push({
          id: `page-${p.id}`,
          group: "Pages",
          title: p.kind === "work" && (p.pr || p.issue) ? `#${p.pr?.number ?? p.issue?.number} ${p.title}` : p.title,
          subtitle: p.kind === "explore" ? [p.base ? "Explore · base" : "Explore", p.branch, p.production ? "production" : null].filter(Boolean).join(" · ") : p.status === "active" ? "Threads & PRs" : `Threads & PRs · ${p.status}`,
          icon: p.kind === "explore" ? "compass" : p.pr ? "pull-request" : p.issue ? "flag" : "sparkle",
          keywords: `page ${p.slug} ${p.branch ?? ""} ${p.kind}`,
          run: () => navigate(paths.page(slug, p)),
        });
      }
    if (slug && board) {
      const appTitle = Object.fromEntries(board.sections.map((s) => [s.app.id, s.app.title]));
      for (const s of board.screens) {
        out.push({
          id: `screen-${s.id}`,
          group: "Screens",
          title: s.title,
          subtitle: `${s.id} · ${appTitle[s.app] ?? s.app}${s.versions > 1 ? ` · v${s.versions}` : ""}`,
          icon: board.sections.find((x) => x.app.id === s.app)?.app.platform === "web" ? "monitor" : "phone",
          keywords: `${s.id} ${s.aliases.join(" ")} ${s.route ?? ""}`,
          run: () => navigate(routeBoardPath(route, { screen: s.id }) ?? paths.board(slug, { screen: s.id })),
        });
      }
    }
    if (slug)
      for (const t of tasks.slice(0, q ? 50 : 6))
        out.push({ id: `task-${t.id}`, group: "Threads", title: `#${t.number} ${t.title}`, subtitle: taskStateMeta(t.state, t.kind).label, icon: "sparkle", keywords: `task thread ${t.number} ${t.kind}`, run: () => navigate(paths.task(slug, t.number)) });
    const goto: [string, IconName, string, string?, boolean?][] = [
      ["Home", "home", paths.home(), "g h", true],
      ["Inbox", "inbox", paths.inbox(), "g i", owner],
      ["Stations", "table", paths.tables(), "g t", owner],
      ["All runs", "play", paths.runs(), "g r", owner],
      ["Add project", "plus", paths.newProject(), "g n", owner],
    ];
    if (slug) {
      goto.unshift(["Board", "board", paths.board(slug), "g b", true], ["Open design canvas", "frame", paths.design(slug), undefined, true]);
      if (owner) goto.splice(1, 0, ["Project runs", "play", paths.projectRuns(slug), undefined, true], ["Setup", "settings", paths.setup(slug), undefined, true], ["Sign-ins", "users", paths.setup(slug, "sign-ins"), undefined, true]);
      if (!owner) goto.splice(1, 0, ["Your comments", "comment", paths.mine(slug), undefined, true]);
    }
    for (const [title, icon, to, shortcut, show] of goto) if (show) out.push({ id: `go-${title}`, group: "Go to", title, icon, shortcut, keywords: to.endsWith("/design") ? "design frames screens prototype ai build" : undefined, run: () => navigate(to) });
    if (owner)
      for (const s of SETTINGS_SECTIONS) out.push({ id: `settings-${s.id}`, group: "Settings", title: `Settings: ${s.label}`, subtitle: s.description, icon: "settings", keywords: s.description, run: () => navigate(paths.settings(s.id)) });
    return out;
  }, [q, slug, route, owner, project, projects, board, pages, tasksMap]);

  const results = useMemo(() => {
    const query = q.trim().toLowerCase().replace(/^#/, "");
    const scored = commands
      .map((c) => ({ c, s: c.group === "Jump to" ? 2000 : Math.max(score(query, c.title), score(query, `${c.keywords ?? ""} ${c.subtitle ?? ""}`) - 300) }))
      .filter((x) => !query || x.s > 0);
    const groups = new Map<string, Cmd[]>();
    for (const g of GROUP_ORDER) groups.set(g, []);
    const sorted = query ? scored.sort((a, b) => b.s - a.s) : scored;
    for (const { c } of sorted) {
      const list = groups.get(c.group)!;
      const cap = query ? 8 : c.group === "Screens" ? 0 : c.group === "Settings" ? 0 : 6;
      if (list.length < cap) list.push(c);
    }
    // With a query, order groups by their best hit.
    const entries = [...groups.entries()].filter(([, l]) => l.length);
    if (query) {
      const best = (l: Cmd[]) => Math.max(...l.map((c) => scored.find((x) => x.c === c)?.s ?? 0));
      entries.sort((a, b) => best(b[1]) - best(a[1]));
    }
    return entries;
  }, [commands, q]);

  const flat = useMemo(() => results.flatMap(([, l]) => l), [results]);
  const activeIdx = Math.min(active, Math.max(0, flat.length - 1));
  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${activeIdx}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeIdx]);

  const runCmd = (c: Cmd) => {
    const r = c.run();
    if (r !== "keep") closePalette();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((activeIdx + 1) % Math.max(1, flat.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((activeIdx - 1 + flat.length) % Math.max(1, flat.length));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const c = flat[activeIdx];
      if (c) runCmd(c);
    } else if (e.key === "Home" && e.ctrlKey) setActive(0);
  };

  let idx = -1;
  return (
    <>
      <div className="palette__search">
        <Icon name="search" size={18} className="palette__search-icon" />
        <input
          data-autofocus
          className="palette__input"
          placeholder={slug ? `Search ${project?.name ?? "this project"}: screens, #threads, actions…` : "Search projects, pages, settings…"}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={flat[activeIdx] ? `${listId}-${activeIdx}` : undefined}
          aria-autocomplete="list"
          autoComplete="off"
          spellCheck={false}
        />
        <Kbd keys="esc" tone="subtle" />
      </div>
      <div ref={listRef} className="palette__list" id={listId} role="listbox" aria-label="Results">
        {flat.length === 0 && (
          <div className="palette__empty">
            <Icon name="search" size={18} />
            <span>No matches for “{q}”.</span>
          </div>
        )}
        {results.map(([group, list]) => (
          <div key={group} role="group" aria-label={group} className="palette__group">
            <div className="palette__group-label" aria-hidden="true">
              {group}
            </div>
            {list.map((c) => {
              idx += 1;
              const i = idx;
              return (
                <div
                  key={c.id}
                  id={`${listId}-${i}`}
                  data-idx={i}
                  role="option"
                  aria-selected={i === activeIdx}
                  className={cx("palette__item", i === activeIdx && "is-active")}
                  onMouseMove={() => i !== activeIdx && setActive(i)}
                  onClick={() => runCmd(c)}
                >
                  <span className="palette__item-icon" aria-hidden="true">
                    {c.leading ?? (c.icon ? <Icon name={c.icon} size={15} /> : null)}
                  </span>
                  <span className="palette__item-text">
                    <span className="palette__item-title">{c.title}</span>
                    {c.subtitle && <span className="palette__item-sub">{c.subtitle}</span>}
                  </span>
                  {c.shortcut ? <Kbd keys={c.shortcut} tone="subtle" /> : i === activeIdx ? <Icon name="arrow-right" size={14} className="palette__enter" /> : null}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="palette__footer" aria-hidden="true">
        <span>
          <Kbd keys="up" tone="subtle" />
          <Kbd keys="down" tone="subtle" /> navigate
        </span>
        <span>
          <Kbd keys="enter" tone="subtle" /> open
        </span>
        <span>
          <Kbd keys="#" tone="subtle" /> thread or comment number
        </span>
      </div>
    </>
  );
}

function NewFlowPrompt() {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const route = useRoute();
  const slug = routeProject(route);
  const submit = async () => {
    if (!slug || !text.trim()) return;
    setBusy(true);
    const t = await action(() => api.launchTask(slug, { kind: "new-flow", text: text.trim() }), { error: "Couldn't start the new flow" });
    setBusy(false);
    if (t) {
      closePalette();
      toast({ title: `Thread #${t.number} started`, body: "T3 is writing the flow. Its lane shows up as proposed when the first try is captured.", tone: "agent", action: { label: "Open", onClick: () => navigate(paths.task(slug, t.number)) } });
    }
  };
  return (
    <div className="palette__newflow">
      <div className="palette__search">
        <button type="button" className="icon-btn icon-btn--ghost icon-btn--sm" aria-label="Back" onClick={() => useShell.setState((s) => ({ palette: { ...s.palette, mode: "main" } }))}>
          <Icon name="arrow-left" size={16} />
        </button>
        <input
          data-autofocus
          className="palette__input"
          placeholder="Describe the journey the flow should walk through"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void submit();
            } else if (e.key === "Backspace" && !text) useShell.setState((s) => ({ palette: { ...s.palette, mode: "main" } }));
          }}
          aria-label="Describe the new flow"
          disabled={busy}
        />
        <Kbd keys="enter" tone="subtle" />
      </div>
      <div className="palette__hint">
        <Icon name="wand" size={16} />
        <div>
          <strong>New flow</strong> launches a T3 thread that writes the e2e flow first, captures it, and shows the screens as a proposed lane. <em>Apply</em> adds the flow to the repo.
          {!slug && <div className="palette__warn">Open a project first.</div>}
        </div>
      </div>
    </div>
  );
}
