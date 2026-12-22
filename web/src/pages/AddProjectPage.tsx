// Add project: (1) give a repository: its URL (cloned first), a folder on this machine, a template or a T3 project,
// (2) review the detected vibeboard.config.json as a form (or JSON), (3) add it. Its existing flows start capturing and
// the board opens; a repo without flows opens its setup page instead (Get started), where T3 can explore the app and
// write the first ones.
import { useEffect, useRef, useState } from "react";
import type { VibeBoardConfig, AppConfig, ServiceConfig } from "../../../src/shared/config";
import type { Project } from "../../../src/shared/types";
import type { AppTemplate, CloneResult, CloneState } from "../../../src/shared/templates";
import { readAddSource, repoLabel, sameRepo } from "../../../src/shared/templates";
import { api, errorMessage } from "../api";
import { navigate, paths, setQuery } from "../router";
import { Page } from "../shell/Page";
import { getState, loadProjects, useT3, useViewer } from "../state";
import { Button, Callout, Icon, Monogram, ProgressBar, Select, Skeleton, Spinner, Switch, TextArea, TextField, cx, plural, toast, usePrefersReducedMotion } from "../ui";
import { PLATFORM_ICON, shortPath } from "./common";
import { openNewProject } from "./openNewProject";
import { useClone } from "./useClone";
import "./pages.css";

type Step = "choose" | "review";

const STEP_LABEL: Record<Step, string> = { choose: "Choose a repository", review: "Review the config" };

interface Detected {
  root: string;
  config: VibeBoardConfig;
  notes: string[];
}

export function AddProjectPage() {
  const viewer = useViewer();
  const [step, setStep] = useState<Step>("choose");
  // The field's text: a URL or a folder. ?repo= fills it in, and never starts a clone by itself: that is a click.
  const [text, setText] = useState(() => new URLSearchParams(window.location.search).get("repo") ?? "");
  const [detected, setDetected] = useState<Detected | null>(null);
  /** The folder being read. */
  const [reading, setReading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The folder clones go into; empty until the daemon says which. */
  const [parent, setParent] = useState("");
  const open = useRef(true);

  const read = async (folder: string, opts: { clone?: CloneResult; restored?: boolean } = {}) => {
    if (!opts.clone) setText(folder);
    setReading(folder);
    setError(null);
    try {
      const found = await api.detectProject(folder);
      if (!getState().projects) await loadProjects();
      if (!open.current) return;
      const known = opts.restored ? undefined : getState().projects?.find((p) => p.root === found.root);
      if (known) {
        toast({ title: `${known.name} is already in vibeboard` });
        navigate(paths.board(known.slug));
        return;
      }
      setDetected({ ...found, notes: [...(opts.clone ? [cloneNote(opts.clone)] : []), ...found.notes] });
      setStep("review");
      // The folder rides in the URL, so a reload (or Back from the board) comes back to this review, not an empty form.
      setQuery({ root: found.root, repo: null });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setReading(null);
    }
  };

  useEffect(() => {
    open.current = true;
    const root = new URLSearchParams(window.location.search).get("root");
    if (root) void read(root, { restored: true });
    return () => {
      open.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (viewer?.role !== "owner") return null;
  const order: Step[] = ["choose", "review"];
  return (
    <Page title="Add project" width="default">
      <ol className="wiz-steps" aria-label="Steps">
        {order.map((s, i) => {
          const at = order.indexOf(step);
          return (
            <li key={s} className={cx("wiz-steps__step", i < at && "is-done", i === at && "is-current")} aria-current={i === at ? "step" : undefined}>
              <span className="wiz-steps__n" aria-hidden="true">
                {i < at ? <Icon name="check" size={12} stroke={3} /> : i + 1}
              </span>
              <span className="wiz-steps__label">{STEP_LABEL[s]}</span>
            </li>
          );
        })}
        {/* Adding the project captures its flows and opens the board (or its setup page, without flows). */}
        <li className="wiz-steps__step">
          <span className="wiz-steps__n" aria-hidden="true">
            {order.length + 1}
          </span>
          <span className="wiz-steps__label">See the board</span>
        </li>
      </ol>

      {step === "choose" && <ChooseStep text={text} setText={setText} parent={parent} setParent={setParent} onRead={read} reading={reading} error={error} setError={setError} />}
      {step === "review" && detected && (
        <ReviewStep
          root={detected.root}
          detected={detected}
          onBack={() => {
            setQuery({ root: null });
            setStep("choose");
          }}
          onAdded={openNewProject}
        />
      )}
    </Page>
  );
}

/** What the review says about a clone that was just made, or found. */
function cloneNote({ existed, remote }: CloneResult): string {
  if (existed) return "It was already cloned here, so nothing was downloaded.";
  return remote === "origin" ? "Cloned. You can push to it, so its remote is origin." : "Cloned. Its remote is upstream: vibeboard never pushes to it.";
}

/** The daemon's words, with the `commands` in them set as code. */
const withCode = (text: string) => text.split("`").map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));

// ---------------------------------------------------------------- 1. choose

interface ChooseStepProps {
  /** The field's text. */
  text: string;
  setText: (text: string) => void;
  /** The folder clones go into. */
  parent: string;
  setParent: (folder: string) => void;
  /** Reads a folder; a clone's folder comes with what the clone was. */
  onRead: (folder: string, opts?: { clone?: CloneResult }) => void;
  reading: string | null;
  error: string | null;
  setError: (error: string | null) => void;
}

function ChooseStep({ text, setText, parent, setParent, onRead, reading, error, setError }: ChooseStepProps) {
  const t3 = useT3().data;
  const field = useRef<HTMLInputElement>(null);
  const card = useRef<HTMLElement>(null);
  const reducedMotion = usePrefersReducedMotion();
  const [templates, setTemplates] = useState<AppTemplate[] | null>(null);
  const [choosingParent, setChoosingParent] = useState(false);
  const { cloning, failure, start, cancel, forget } = useClone((clone) => onRead(clone.root, { clone }));

  const source = readAddSource(text);
  const busy = cloning !== null || reading !== null;
  const parentError = failure?.code === "clone_exists" || failure?.code === "bad_parent" ? failure.message : null;

  const clone = (repo: string, into: string, at?: CloneState) => {
    // In the URL while it runs, so a reload comes back to it.
    setQuery({ repo });
    void start(repo, into, at);
  };

  useEffect(() => {
    let live = true;
    api
      .templates()
      .then((d) => {
        if (!live) return;
        setTemplates(d.templates);
        if (!parent) setParent(shortPath(d.cloneParent, 99));
        // The clone this page was following before a reload, or one that was left running.
        const under = text ? d.cloning.find((c) => source?.kind === "repo" && sameRepo(c.repo, source.url)) : d.cloning[0];
        if (!under) return;
        setText(text || under.repo);
        clone(text || under.repo, under.root.slice(0, under.root.lastIndexOf("/")), under);
      })
      .catch(() => live && setTemplates([]));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = () => {
    if (source?.kind === "folder") onRead(source.path);
    else if (source) clone(text, parent);
    else setError(text.trim() ? "That is not a repository URL. A folder starts with / or ~." : "Paste a repository's URL, or give its folder.");
  };

  const pickTemplate = (t: AppTemplate) => {
    setError(null);
    setText(t.repo);
    clone(t.repo, parent);
    field.current?.focus({ preventScroll: true });
    card.current?.scrollIntoView({ block: "center", behavior: reducedMotion ? "auto" : "smooth" });
  };

  const goesTo = source?.kind === "repo" && parent ? `${parent.replace(/\/+$/, "")}/${source.name}` : null;
  return (
    <div className="wiz">
      <section className="pcard pcard--pad wiz__card" ref={card}>
        <h2 className="wiz__h">Where is the repository?</h2>
        <p className="wiz__p">Paste its URL to clone it, or give a folder on this computer. vibeboard finds its apps and e2e flows, and changes nothing until you confirm.</p>
        <form
          className="wiz__add"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) submit();
          }}
        >
          <div className="wiz__path">
            <TextField
              ref={field}
              label="Repository URL or folder"
              hideLabel
              icon={source?.kind === "folder" ? "folder" : "link"}
              mono
              size="lg"
              placeholder="github.com/owner/repo or ~/folder"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setError(null);
                forget();
              }}
              readOnly={busy}
              error={error}
              hint={
                cloning ? null : reading ? (
                  "Looking for apps and flows…"
                ) : goesTo ? (
                  <>
                    Clones into <span className="mono">{shortPath(goesTo, 99)}</span>
                    {!choosingParent && !parentError && (
                      <button type="button" className="wiz__change" onClick={() => setChoosingParent(true)}>
                        Change
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    From a terminal: <code>vibeboard init</code> with the same URL, or inside the folder.
                  </>
                )
              }
              autoFocus
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
            />
            <Button type="submit" variant="primary" size="lg" iconRight="arrow-right" loading={busy} className="wiz__go">
              {source?.kind === "repo" ? "Clone" : "Continue"}
            </Button>
          </div>
          {cloning && <CloneProgress repo={source?.kind === "repo" ? repoLabel(source.url) : cloning.repo} at={cloning.at} cancelling={cloning.cancelling} onCancel={cancel} />}
          {!cloning && source?.kind === "repo" && (choosingParent || parentError) && (
            <TextField
              label="Clone into"
              className="wiz__clone-to"
              icon="folder"
              mono
              value={parent}
              onChange={(e) => {
                setChoosingParent(true);
                setParent(e.target.value);
                forget();
              }}
              readOnly={busy}
              error={parentError}
              hint="The clone gets a folder of its own in here."
              autoFocus
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
            />
          )}
        </form>
        {failure && !parentError && (
          <Callout tone="error" title="Couldn't clone it">
            {withCode(failure.message)}
          </Callout>
        )}
      </section>

      <TemplatesSection templates={templates} cloning={cloning?.repo ?? null} onPick={pickTemplate} busy={busy} />
      <T3ProjectsSection connected={t3?.connected ?? null} reading={reading} onPick={onRead} busy={busy} />
    </div>
  );
}

const STAGE: Record<CloneState["stage"], string> = { starting: "Connecting", downloading: "Downloading", unpacking: "Unpacking", writing: "Writing the files" };

const size = (bytes: number) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} KB` : bytes < 1e9 ? `${Math.round(bytes / 1e6)} MB` : `${(bytes / 1e9).toFixed(1)} GB`);

/** How far a clone is: a bar, in words what git is doing, and the way out. */
function CloneProgress({ repo, at, cancelling, onCancel }: { repo: string; at: CloneState | null; cancelling: boolean; onCancel: () => void }) {
  const progress = at?.progress ?? null;
  return (
    <div className="wiz__clone">
      <ProgressBar value={progress} label={`Cloning ${repo}`} />
      <div className="wiz__clone-at">
        <span role="status">{STAGE[at?.stage ?? "starting"]}</span>
        {progress !== null && <span>{Math.round(progress * 100)}%</span>}
        {at?.received != null && <span>{size(at.received)}</span>}
        <Button size="sm" variant="ghost" onClick={onCancel} loading={cancelling} className="wiz__clone-stop">
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** The tested templates: a click clones one, like a pasted URL. */
function TemplatesSection({ templates, cloning, onPick, busy }: { templates: AppTemplate[] | null; cloning: string | null; onPick: (t: AppTemplate) => void; busy: boolean }) {
  if (templates?.length === 0) return null;
  return (
    <section className="wiz__cands" aria-labelledby="tpl-title">
      <h3 className="wiz__sub" id="tpl-title">
        Or start from a template
      </h3>
      <p className="wiz__p muted">Full-stack apps vibeboard was tested on. vibeboard clones it, then Get started sets up its database, test accounts and first flows.</p>
      {!templates ? (
        <div className="cands">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} height={76} radius={12} />
          ))}
        </div>
      ) : (
        <ul className="cands" aria-label="Templates">
          {templates.map((t) => {
            const mine = cloning !== null && sameRepo(cloning, t.repo);
            return (
              <li key={t.id}>
                <button type="button" className={cx("cand", mine && "is-busy")} onClick={() => onPick(t)} disabled={busy} title={t.repo}>
                  <Monogram name={t.title} color="#2f855a" size={36} />
                  <span className="cand__text">
                    <span className="cand__title">{t.title}</span>
                    <span className="cand__root">{t.stack}</span>
                    <span className="cand__blurb muted">{t.blurb}</span>
                    {t.note && <span className="cand__blurb cand__note">{t.note}</span>}
                  </span>
                  {mine ? <Spinner size={16} className="cand__go" /> : <Icon name="arrow-right" size={16} className="cand__go" />}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** T3 Code's projects that vibeboard doesn't have yet: a click reads that folder. */
function T3ProjectsSection({ connected, reading, onPick, busy }: { connected: boolean | null; reading: string | null; onPick: (folder: string) => void; busy: boolean }) {
  const [cands, setCands] = useState<{ data: { t3ProjectId: string; title: string; root: string; icon: string | null }[] | null; error: string | null }>({ data: null, error: null });
  useEffect(() => {
    let live = true;
    api
      .projectCandidates()
      .then((data) => live && setCands({ data, error: null }))
      .catch((err) => live && setCands({ data: [], error: errorMessage(err) }));
    return () => {
      live = false;
    };
  }, []);
  return (
    <section className="wiz__cands" aria-labelledby="cands-title">
      <h3 className="wiz__sub" id="cands-title">
        Or pick a T3 project that isn't in vibeboard yet
      </h3>
      {!cands.data ? (
        <div className="cands">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} height={76} radius={12} />
          ))}
        </div>
      ) : cands.data.length === 0 ? (
        <div className="runs__idle">
          <Icon name="info" size={18} />
          <span>{cands.error ? cands.error : connected === false ? "Connect T3 to see its projects here." : "Every T3 project is already in vibeboard."}</span>
        </div>
      ) : (
        <ul className="cands">
          {cands.data.map((c) => (
            <li key={c.t3ProjectId}>
              <button type="button" className={cx("cand", reading === c.root && "is-busy")} onClick={() => onPick(c.root)} disabled={busy}>
                <Monogram name={c.title} color="#5b5bd6" size={36} src={c.icon} />
                <span className="cand__text">
                  <span className="cand__title">{c.title}</span>
                  <span className="cand__root mono" title={c.root}>
                    {shortPath(c.root, 3)}
                  </span>
                </span>
                {reading === c.root ? <Spinner size={16} className="cand__go" /> : <Icon name="arrow-right" size={16} className="cand__go" />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- 2. review

function validate(cfg: unknown): string[] {
  const errs: string[] = [];
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) return ["The config must be a JSON object."];
  const c = cfg as Record<string, unknown>;
  if (c.version !== 1) errs.push("“version” must be 1.");
  const apps = c.apps as Record<string, unknown> | undefined;
  if (!apps || typeof apps !== "object" || Object.keys(apps).length === 0) errs.push("“apps” needs at least one app.");
  else
    for (const [id, a] of Object.entries(apps)) {
      const app = a as Partial<AppConfig>;
      if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) errs.push(`App id “${id}”: lowercase letters, digits and dashes.`);
      if (!app.title) errs.push(`apps.${id}.title is missing.`);
      if (!["ios", "android", "web"].includes(String(app.platform))) errs.push(`apps.${id}.platform must be ios, android or web.`);
      if (!["maestro", "playwright", "custom"].includes(String(app.runner))) errs.push(`apps.${id}.runner must be maestro, playwright or custom.`);
      if (!app.flowsDir) errs.push(`apps.${id}.flowsDir is missing.`);
      if (!Array.isArray(app.inputs) || app.inputs.length === 0) errs.push(`apps.${id}.inputs needs at least one glob.`);
    }
  const services = (c.services ?? {}) as Record<string, Partial<ServiceConfig>>;
  for (const [id, s] of Object.entries(services)) {
    if (!s.start) errs.push(`services.${id}.start is missing.`);
    if (!s.port || (!s.port.fixed && !s.port.range)) errs.push(`services.${id}.port needs “fixed” or “range”.`);
    else if (s.port.range && (s.port.range.length !== 2 || s.port.range[0] > s.port.range[1])) errs.push(`services.${id}.port.range must be [low, high].`);
  }
  return errs;
}

function jsonError(text: string): string | null {
  try {
    JSON.parse(text);
    return null;
  } catch (e) {
    const m = (e as Error).message;
    const pos = /position (\d+)/.exec(m);
    if (pos) {
      const before = text.slice(0, Number(pos[1]));
      const line = before.split("\n").length;
      return `${m.replace(/ in JSON at position \d+.*$/, "")} (line ${line})`;
    }
    return m;
  }
}

const lines = (s: string) =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

function ReviewStep({ root, detected, onBack, onAdded }: { root: string; detected: { config: VibeBoardConfig; notes: string[] }; onBack: () => void; onAdded: (p: Project) => Promise<void> }) {
  const [cfg, setCfg] = useState<VibeBoardConfig>(() => structuredClone(detected.config));
  const [name, setName] = useState(detected.config.name ?? root.split("/").pop() ?? "");
  const [json, setJson] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // On by default: thread checkouts start from a commit, so an uncommitted config is missing there and Apply collides with it.
  const [commitConfig, setCommitConfig] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const parseErr = json !== null ? jsonError(json) : null;
  const writes = !(detected.notes.some((n) => n.includes("using it as is")) && json === null && JSON.stringify(cfg) === JSON.stringify(detected.config));
  const effective: VibeBoardConfig | null = json === null ? cfg : parseErr ? null : (JSON.parse(json) as VibeBoardConfig);
  const problems = effective ? validate(effective) : [];

  const setApp = (id: string, patch: Partial<AppConfig>) => setCfg((c) => ({ ...c, apps: { ...c.apps, [id]: { ...c.apps[id], ...patch } } }));
  const setService = (id: string, patch: Partial<ServiceConfig>) => setCfg((c) => ({ ...c, services: { ...(c.services ?? {}), [id]: { ...(c.services?.[id] as ServiceConfig), ...patch } } }));

  const toggleJson = (on: boolean) => {
    if (on) setJson(JSON.stringify({ ...cfg, name: name || undefined }, null, 2));
    else if (json !== null && !parseErr) {
      const next = JSON.parse(json) as VibeBoardConfig;
      setCfg(next);
      if (next.name) setName(next.name);
      setJson(null);
    } else if (json !== null) setJson(null);
  };

  const add = async () => {
    if (!effective || problems.length) return;
    setAdding(true);
    setError(null);
    try {
      const final = { ...effective, name: name.trim() || effective.name };
      const p = await api.addProject({ root, name: name.trim() || undefined, config: final, commitConfig: writes && commitConfig });
      await onAdded(p);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="wiz">
      <section className="pcard pcard--pad wiz__card">
        <div className="wiz__review-head">
          <div>
            <h2 className="wiz__h">Review vibeboard.config.json</h2>
            <p className="wiz__p mono">{root}</p>
          </div>
          <Switch checked={json !== null} onChange={toggleJson} label="Edit JSON" />
        </div>
        {detected.notes.length > 0 && (
          <ul className="wiz__notes" aria-label="What vibeboard found">
            {detected.notes.map((n, i) => (
              <li key={i}>
                <Icon name={n.startsWith("No app detected") ? "warning" : "check"} size={14} stroke={2.4} /> <span>{withCode(n)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {json !== null ? (
        <section className="pcard pcard--pad wiz__card">
          <TextArea label="vibeboard.config.json" mono minRows={18} maxRows={40} value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} error={parseErr} className="wiz__json" />
        </section>
      ) : (
        <>
          <section className="pcard pcard--pad wiz__card">
            <h3 className="wiz__sub">Project</h3>
            <div className="wiz__grid">
              <TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} />
              <TextField label="Base branch" mono value={cfg.baseBranch ?? "main"} onChange={(e) => setCfg({ ...cfg, baseBranch: e.target.value })} hint="Screens without a shot on the viewed branch show this branch's." />
            </div>
          </section>

          {Object.entries(cfg.apps).map(([id, app]) => (
            <section key={id} className="pcard pcard--pad wiz__card" aria-label={`App ${id}`}>
              <h3 className="wiz__sub">
                <Icon name={PLATFORM_ICON[app.platform]} size={16} /> App <span className="mono">{id}</span>
              </h3>
              <div className="wiz__grid">
                <TextField label="Title" value={app.title} onChange={(e) => setApp(id, { title: e.target.value })} hint="The board section's name." />
                <Select label="Platform" value={app.platform} onChange={(e) => setApp(id, { platform: e.target.value as AppConfig["platform"] })} options={[{ value: "ios", label: "iOS" }, { value: "android", label: "Android" }, { value: "web", label: "Web" }]} />
                <Select label="Runner" value={app.runner} onChange={(e) => setApp(id, { runner: e.target.value as AppConfig["runner"] })} options={[{ value: "playwright", label: "Playwright" }, { value: "maestro", label: "Maestro" }, { value: "custom", label: "Custom command" }]} />
                <TextField label="Flows directory" mono value={app.flowsDir} onChange={(e) => setApp(id, { flowsDir: e.target.value })} hint="Each flow file is a lane." />
                <TextArea
                  label="Inputs"
                  mono
                  minRows={2}
                  value={app.inputs.join("\n")}
                  onChange={(e) => setApp(id, { inputs: lines(e.target.value) })}
                  hint="Globs whose changes affect this app's UI, one per line. They decide what is stale."
                  className="wiz__span2"
                />
              </div>
            </section>
          ))}

          {cfg.services && Object.keys(cfg.services).length > 0 && (
            <section className="pcard pcard--pad wiz__card">
              <h3 className="wiz__sub">
                <Icon name="terminal" size={16} /> Dev servers
              </h3>
              {Object.entries(cfg.services).map(([id, s]) => (
                <div key={id} className="wiz__grid wiz__service">
                  <TextField label={`${id}: start command`} mono value={s.start} onChange={(e) => setService(id, { start: e.target.value })} hint="${port} is the allocated port." className="wiz__span2" />
                  <TextField
                    label="Ports from"
                    type="number"
                    value={String(s.port.range?.[0] ?? s.port.fixed ?? "")}
                    onChange={(e) => setService(id, { port: { range: [Number(e.target.value), s.port.range?.[1] ?? Number(e.target.value) + 99] } })}
                  />
                  <TextField
                    label="to"
                    type="number"
                    value={String(s.port.range?.[1] ?? s.port.fixed ?? "")}
                    onChange={(e) => setService(id, { port: { range: [s.port.range?.[0] ?? Number(e.target.value), Number(e.target.value)] } })}
                  />
                </div>
              ))}
            </section>
          )}

          <section className="pcard pcard--pad wiz__card">
            <h3 className="wiz__sub">
              <Icon name="git-branch" size={16} /> Thread worktrees
            </h3>
            <div className="wiz__grid">
              <TextField label="Install command" mono value={cfg.worktree?.install ?? ""} onChange={(e) => setCfg({ ...cfg, worktree: { ...cfg.worktree, install: e.target.value } })} hint="Runs once per task worktree before any capture." className="wiz__span2" />
              <TextArea label="Copy into each worktree" mono minRows={1} value={(cfg.worktree?.copyFiles ?? []).join("\n")} onChange={(e) => setCfg({ ...cfg, worktree: { ...cfg.worktree, copyFiles: lines(e.target.value) } })} hint="Untracked files the app needs, like .env.local. One per line." className="wiz__span2" />
            </div>
          </section>
        </>
      )}

      {problems.length > 0 && (
        <Callout tone="error" title={`Fix ${plural(problems.length, "problem")} first`}>
          <ul className="wiz__problems">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Callout>
      )}
      {error && <Callout tone="error" title="Couldn't add the project">{error}</Callout>}

      <div className="wiz__actions">
        <Button variant="ghost" icon="arrow-left" onClick={onBack}>
          Back
        </Button>
        {writes ? (
          <Switch checked={commitConfig} onChange={setCommitConfig} label="Commit vibeboard.config.json" description="On the checked-out branch, so threads start with it. Off: it stays uncommitted until you commit it." />
        ) : (
          <span className="wiz__hint muted">Adds the project. Its committed vibeboard.config.json stays as it is.</span>
        )}
        <Button variant="primary" size="lg" icon="plus" loading={adding} disabled={!effective || problems.length > 0} onClick={() => void add()}>
          Add project
        </Button>
      </div>
    </div>
  );
}
