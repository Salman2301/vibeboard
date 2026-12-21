// Add project: (1) choose a repo, a T3 project, a tested template or a pasted repository (cloned first), (2) review the detected vibeboard.config.json as a
// form (or JSON), (3) add it. Its existing flows start capturing and the board opens; a repo without flows
// opens its setup page instead (Get started), where T3 can explore the app and write the first ones.
import { useEffect, useState } from "react";
import type { VibeBoardConfig, AppConfig, ServiceConfig } from "../../../src/shared/config";
import type { Project } from "../../../src/shared/types";
import type { AppTemplate } from "../../../src/shared/templates";
import { parseRepoRef } from "../../../src/shared/templates";
import { api, errorMessage } from "../api";
import { Page } from "../shell/Page";
import { useT3, useViewer } from "../state";
import { Button, Callout, Icon, Monogram, Select, Skeleton, Spinner, Switch, TextArea, TextField, cx, plural } from "../ui";
import { PLATFORM_ICON, shortPath } from "./common";
import { openNewProject } from "./openNewProject";
import "./pages.css";

type Step = "choose" | "review";

const STEP_LABEL: Record<Step, string> = { choose: "Choose a repository", review: "Review the config" };

export function AddProjectPage() {
  const viewer = useViewer();
  const [step, setStep] = useState<Step>("choose");
  const [root, setRoot] = useState("");
  const [detected, setDetected] = useState<{ config: VibeBoardConfig; notes: string[] } | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [detectError, setDetectError] = useState<string | null>(null);

  const detect = async (path: string) => {
    const p = path.trim();
    if (!p) {
      setDetectError("Enter the path of a git repository.");
      return;
    }
    if (!p.startsWith("/") && !p.startsWith("~")) {
      setDetectError("Use an absolute path (starting with / or ~).");
      return;
    }
    setRoot(p);
    setDetecting(true);
    setDetectError(null);
    try {
      setDetected(await api.detectProject(p));
      setStep("review");
      // The path rides in the URL, so a reload (or Back from the board) comes back to this review, not an empty form.
      const url = new URL(window.location.href);
      url.searchParams.set("root", p);
      window.history.replaceState(window.history.state, "", url);
    } catch (err) {
      setDetectError(errorMessage(err));
    } finally {
      setDetecting(false);
    }
  };

  useEffect(() => {
    const fromUrl = new URL(window.location.href).searchParams.get("root");
    if (fromUrl) void detect(fromUrl);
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

      {step === "choose" && <ChooseStep root={root} setRoot={setRoot} onDetect={detect} detecting={detecting} error={detectError} />}
      {step === "review" && detected && (
        <ReviewStep
          root={root}
          detected={detected}
          onBack={() => {
            const url = new URL(window.location.href);
            url.searchParams.delete("root");
            window.history.replaceState(window.history.state, "", url);
            setStep("choose");
          }}
          onAdded={openNewProject}
        />
      )}
    </Page>
  );
}

// ---------------------------------------------------------------- 1. choose

function ChooseStep({ root, setRoot, onDetect, detecting, error }: { root: string; setRoot: (s: string) => void; onDetect: (p: string) => void; detecting: boolean; error: string | null }) {
  const t3 = useT3().data;
  const [cands, setCands] = useState<{ data: { t3ProjectId: string; title: string; root: string; icon: string | null }[] | null; error: string | null }>({ data: null, error: null });
  const [picked, setPicked] = useState<string | null>(null);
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
    <div className="wiz">
      <section className="pcard pcard--pad wiz__card">
        <h2 className="wiz__h">Where is the repository?</h2>
        <p className="wiz__p">vibeboard looks for apps (Expo / React Native, Vite, Next…), existing Maestro and Playwright flows and the package manager. Nothing is written until you confirm.</p>
        <form
          className="wiz__path"
          onSubmit={(e) => {
            e.preventDefault();
            onDetect(root);
          }}
        >
          <TextField
            label="Path of the main checkout"
            hideLabel
            icon="folder"
            mono
            size="lg"
            placeholder="Absolute path of a git repository"
            value={root}
            onChange={(e) => setRoot(e.target.value)}
            error={error}
            autoFocus
            spellCheck={false}
            autoComplete="off"
          />
          <Button type="submit" variant="primary" size="lg" icon="search" loading={detecting && !picked}>
            Detect
          </Button>
        </form>
        <p className="wiz__tip muted">
          From a terminal, <code>vibeboard init</code> inside the repository does the same.
        </p>
      </section>

      <TemplatesSection onCloned={(path) => { setRoot(path); onDetect(path); }} busy={detecting} />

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
            <span>{cands.error ? cands.error : t3 && !t3.connected ? "Connect T3 to see its projects here." : "Every T3 project is already in vibeboard."}</span>
          </div>
        ) : (
          <ul className="cands">
            {cands.data.map((c) => (
              <li key={c.t3ProjectId}>
                <button
                  type="button"
                  className={cx("cand", picked === c.t3ProjectId && detecting && "is-busy")}
                  onClick={() => {
                    setPicked(c.t3ProjectId);
                    setRoot(c.root);
                    onDetect(c.root);
                  }}
                  disabled={detecting}
                >
                  <Monogram name={c.title} color="#5b5bd6" size={36} src={c.icon} />
                  <span className="cand__text">
                    <span className="cand__title">{c.title}</span>
                    <span className="cand__root mono" title={c.root}>
                      {shortPath(c.root, 3)}
                    </span>
                  </span>
                  {picked === c.t3ProjectId && detecting ? <Spinner size={16} className="cand__go" /> : <Icon name="arrow-right" size={16} className="cand__go" />}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

// A tested template, or any repository the owner pastes: cloned into a folder (its remote named `upstream`, so
// nothing is pushed back to it), then detected like a local repo.
function TemplatesSection({ onCloned, busy }: { onCloned: (root: string) => void; busy: boolean }) {
  const [data, setData] = useState<{ templates: AppTemplate[]; cloneParent: string } | null>(null);
  const [parent, setParent] = useState("");
  const [pasted, setPasted] = useState("");
  const [cloning, setCloning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api
      .templates()
      .then((d) => {
        if (!live) return;
        setData(d);
        setParent(d.cloneParent);
      })
      .catch(() => live && setData({ templates: [], cloneParent: "" }));
    return () => {
      live = false;
    };
  }, []);
  const clone = async (key: string, repo: string) => {
    setCloning(key);
    setError(null);
    try {
      const r = await api.cloneRepo(repo, parent.trim() || undefined);
      onCloned(r.root);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCloning(null);
    }
  };
  const ref = pasted.trim() ? parseRepoRef(pasted) : null;
  const disabled = busy || cloning !== null;
  return (
    <section className="wiz__cands" aria-labelledby="tpl-title">
      <h3 className="wiz__sub" id="tpl-title">
        Or start from a template
      </h3>
      <p className="wiz__p muted">Full-stack apps vibeboard was tested on. vibeboard clones it, then Get started sets up its database, test accounts and first flows.</p>
      <form
        className="wiz__path"
        onSubmit={(e) => {
          e.preventDefault();
          if (ref) void clone("pasted", pasted);
        }}
      >
        <TextField
          label="Repository to clone"
          hideLabel
          icon="git-branch"
          mono
          placeholder="Paste a GitHub URL or owner/repo"
          value={pasted}
          onChange={(e) => setPasted(e.target.value)}
          error={pasted.trim() && !ref ? "Paste a GitHub URL, owner/repo, or a git URL." : null}
          spellCheck={false}
          autoComplete="off"
        />
        <Button type="submit" variant="secondary" icon="plus" loading={cloning === "pasted"} disabled={!ref || disabled}>
          Clone
        </Button>
      </form>
      {!data ? (
        <div className="cands">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} height={76} radius={12} />
          ))}
        </div>
      ) : (
        <ul className="cands" aria-label="Templates">
          {data.templates.map((t) => (
            <li key={t.id}>
              <button type="button" className={cx("cand", cloning === t.id && "is-busy")} onClick={() => void clone(t.id, t.repo)} disabled={disabled} title={t.repo}>
                <Monogram name={t.title} color="#2f855a" size={36} />
                <span className="cand__text">
                  <span className="cand__title">{t.title}</span>
                  <span className="cand__root">{t.stack}</span>
                  <span className="cand__blurb muted">{t.blurb}</span>
                  {t.note && <span className="cand__blurb cand__note">{t.note}</span>}
                </span>
                {cloning === t.id ? <Spinner size={16} className="cand__go" /> : <Icon name="arrow-right" size={16} className="cand__go" />}
              </button>
            </li>
          ))}
        </ul>
      )}
      {data && (
        <div className="wiz__clone-to">
          <TextField label="Clone into" mono size="sm" value={parent} onChange={(e) => setParent(e.target.value)} hint="Each clone gets its own folder here. Its GitHub repo is kept as the upstream remote, so vibeboard never pushes to it." spellCheck={false} autoComplete="off" />
        </div>
      )}
      {cloning && <p className="muted">Cloning… a big repository can take a minute.</p>}
      {error && <Callout tone="error" title="Couldn't clone it">{error}</Callout>}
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
                <Icon name={n.startsWith("No app detected") ? "warning" : "check"} size={14} stroke={2.4} /> {n}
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
