// /p/:slug/setup (owner): a project's setup, in sections with anchors (paths.setup(slug, section)):
//   Initialize    a read-only T3 init task proposes roles, environments, routes and notes; or set up by hand
//   Environments  one explore page per branch (production flag, deployed URL), and whether the data is production data
//   Roles         public + signed-in roles: who they are, their apps, home route, how they sign in
//   Sign-ins      an email and password per signed-in role (accounts.json on this Mac; passwords never shown)
//   Budget        new screens per Explore; then Confirm creates the pages and roles, seeds the frontier and
//                 memory, and starts the first Explore on the base page
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Account, ModelSelection, ProjectSetup, ProjectSummary, SetupConfirm, SetupEnvironment, SetupProposal, SetupRole, Task } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { AccountRow, ROLE_ID, accountEnv, roleIdFrom } from "../board/AccountsDialog";
import { Link, navigate, paths, SETUP_SECTIONS, type SetupSection } from "../router";
import { Page } from "../shell/Page";
import { action, loadSetup, upsertTask, useCatalog, useProject, useSettings, useSetup, useTask } from "../state";
import {
  Badge,
  Button,
  Callout,
  Checkbox,
  ErrorState,
  Icon,
  IconButton,
  LoadingState,
  ModelPicker,
  RelativeTime,
  SkeletonText,
  Switch,
  TaskStateChip,
  TextArea,
  TextField,
  cx,
  plural,
  toast,
  type IconName,
} from "../ui";
import { BranchField, BudgetField, ENV_ID, envIdFrom, urlProblem } from "./fields";
import { DatabaseSection } from "./DatabaseSection";
import { LocalEnvCard } from "./LocalEnvCard";
import { OnboardingCard } from "./Onboarding";
import { SeedWithAI } from "./SeedWithAI";
import { SignUpRow } from "./SignUpRow";
import "../pages/pages.css";
import "./setup.css";

const SECTION: Record<SetupSection, { label: string; icon: IconName }> = {
  start: { label: "Get started", icon: "flag" },
  initialize: { label: "Initialize", icon: "sparkle" },
  environments: { label: "Environments", icon: "git-branch" },
  roles: { label: "Roles", icon: "users" },
  "sign-ins": { label: "Sign-ins", icon: "lock" },
  "local-env": { label: "Local environment", icon: "cpu" },
  database: { label: "Database", icon: "table" },
  budget: { label: "Explore budget", icon: "compass" },
};

const PUBLIC_ROLE: SetupRole = { id: "public", title: "Public", description: "Signed out", public: true, apps: [], home: null, signIn: null, accountHint: null };

/** A role being edited; `fresh` roles were added here, so their id still follows the title. */
type DraftRole = SetupRole & { fresh?: boolean };

interface Draft {
  roles: DraftRole[];
  environments: SetupEnvironment[];
  budget: number;
  productionData: boolean;
}

/** The proposal's roles over the saved ones, by id (its order first); saved roles it doesn't name stay. */
function mergeRoles(saved: SetupRole[], proposed: SetupRole[]): SetupRole[] {
  const byId = new Map(saved.map((r) => [r.id, r]));
  const merged = proposed.map((r) => ({ ...byId.get(r.id), ...r }));
  return [...merged, ...saved.filter((r) => !proposed.some((p) => p.id === r.id))];
}

/** What the form starts from: the setup, or the proposal while one waits for review. Always a public role and the base branch. */
function seed(setup: ProjectSetup, baseBranch: string): Draft {
  const p = setup.state === "proposed" ? setup.proposal : null;
  const roles = p ? mergeRoles(setup.roles, p.roles) : setup.roles;
  const environments = p && p.environments.length ? p.environments : setup.environments;
  return {
    roles: roles.some((r) => r.public) ? roles : [PUBLIC_ROLE, ...roles],
    environments: environments.some((e) => e.branch === baseBranch) ? environments : [{ id: envIdFrom(baseBranch) || "main", title: baseBranch, branch: baseBranch, production: false, url: null }, ...environments],
    budget: setup.budget || 20,
    productionData: p ? p.productionData || setup.productionData : setup.productionData,
  };
}

const strip = (roles: DraftRole[]): SetupRole[] => roles.map(({ fresh: _, ...r }) => ({ ...r, home: r.home?.trim() || null, signIn: r.signIn?.trim() || null, accountHint: r.accountHint?.trim() || null }));

interface Problems {
  env: Record<number, { id?: string; branch?: string; url?: string }>;
  role: Record<number, { id?: string; title?: string }>;
  list: string[];
}

function check(d: Draft): Problems {
  const out: Problems = { env: {}, role: {}, list: [] };
  const envIds = d.environments.map((e) => e.id);
  d.environments.forEach((e, i) => {
    const p: Problems["env"][number] = {};
    if (!ENV_ID.test(e.id)) p.id = "Lower-case letters, digits and dashes.";
    else if (envIds.indexOf(e.id) !== i) p.id = `"${e.id}" is used twice.`;
    if (!e.branch.trim()) p.branch = "Pick a branch.";
    const url = urlProblem(e.url ?? "");
    if (url) p.url = url;
    if (Object.keys(p).length) {
      out.env[i] = p;
      out.list.push(`Environment ${e.title || e.id || i + 1}: ${Object.values(p).join(" ")}`);
    }
  });
  const roleIds = d.roles.map((r) => r.id);
  d.roles.forEach((r, i) => {
    const p: Problems["role"][number] = {};
    if (!r.title.trim()) p.title = "Give it a name.";
    if (!r.public) {
      if (!ROLE_ID.test(r.id)) p.id = "Start with a letter: lower-case letters, digits and dashes.";
      else if (r.id === "public") p.id = '"public" is the signed-out role.';
      else if (roleIds.indexOf(r.id) !== i) p.id = `"${r.id}" is used twice.`;
    }
    if (Object.keys(p).length) {
      out.role[i] = p;
      out.list.push(`Role ${r.title || r.id || i + 1}: ${Object.values(p).join(" ")}`);
    }
  });
  if (d.roles.filter((r) => r.public).length > 1) out.list.push("Keep one public role.");
  return out;
}

export function SetupPage({ project: slug, section }: { project: string; section: SetupSection | null }) {
  const res = useSetup(slug);
  const project = useProject(slug);
  return (
    <Page project={slug} title="Setup" width="wide" bodyClassName="set-page">
      {project.status === "error" ? (
        <ErrorState title="Couldn't load the project" error={project.error} onRetry={project.reload} size="page" />
      ) : res.status === "error" && !res.data ? (
        <ErrorState title="Couldn't load the setup" error={res.error} onRetry={res.reload} size="page" />
      ) : !res.data || !project.data ? (
        <LoadingState label="Loading the setup…" size="page" />
      ) : (
        <SetupForm key={project.data.id} slug={slug} project={project.data} setup={res.data} section={section} />
      )}
    </Page>
  );
}

function scrollToSection(id: SetupSection, smooth: boolean): void {
  document.getElementById(`setup-${id}`)?.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
}

function SetupForm({ slug, project, setup, section }: { slug: string; project: ProjectSummary; setup: ProjectSetup; section: SetupSection | null }) {
  const baseBranch = project.baseBranch;
  const [draft, setDraft] = useState<Draft>(() => seed(setup, baseBranch));
  const [dirty, setDirty] = useState(false);
  // A newer setup (the proposal arriving, a save elsewhere) replaces the draft, unless it has edits.
  const seededAt = useRef(setup.updatedAt);
  const [newer, setNewer] = useState(false);
  useEffect(() => {
    if (setup.updatedAt === seededAt.current) return;
    seededAt.current = setup.updatedAt;
    if (dirty) setNewer(true);
    else setDraft(seed(setup, baseBranch));
  }, [setup, dirty, baseBranch]);
  const reseed = () => {
    setDraft(seed(setup, baseBranch));
    setDirty(false);
    setNewer(false);
  };
  const edit = (fn: (d: Draft) => Draft) => {
    setDraft(fn);
    setDirty(true);
  };

  // /setup/sign-ins etc. scroll to that section (at once on arrival, smoothly after).
  const arrived = useRef(false);
  useEffect(() => {
    if (section) scrollToSection(section, arrived.current);
    arrived.current = true;
  }, [section]);

  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const loadAccounts = useCallback(() => {
    setAccountsError(null);
    api.accounts(slug).then(setAccounts, (err: unknown) => setAccountsError(errorMessage(err)));
  }, [slug]);
  useEffect(loadAccounts, [loadAccounts]);

  const problems = useMemo(() => check(draft), [draft]);
  const signedIn = draft.roles.filter((r) => !r.public && ROLE_ID.test(r.id) && r.id !== "public");
  const ready = accounts ? signedIn.filter((r) => accounts.find((a) => a.id === r.id)?.ready).length : 0;
  const current = section ?? "initialize";

  return (
    <div className="set-layout">
      <nav className="set-nav" aria-label="Setup sections">
        <h2 className="set-nav__title">Setup</h2>
        <ul>
          {SETUP_SECTIONS.map((id) => (
            <li key={id}>
              <Link to={paths.setup(slug, id)} replace className={cx("set-nav__item", current === id && "is-active")} aria-current={current === id ? "location" : undefined} onClick={() => scrollToSection(id, true)}>
                <Icon name={SECTION[id].icon} size={15} />
                <span>{SECTION[id].label}</span>
                {id === "initialize" && setup.state === "proposed" && <span className="setup-nav__dot setup-nav__dot--try" aria-label="Proposal to review" />}
                {id === "sign-ins" && signedIn.length > 0 && accounts && (
                  <span className={cx("setup-nav__count", ready === signedIn.length && "is-done")}>
                    {ready}/{signedIn.length}
                  </span>
                )}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      <div className="set-main setup">
        <header className="set-head">
          <h2 className="set-head__title">Set up {project.name}</h2>
          <p className="set-head__desc">{headline(setup)}</p>
        </header>
        {newer && (
          <Callout
            tone="agent"
            title={setup.state === "proposed" ? "T3's proposal arrived" : "The setup changed"}
            actions={
              <Button size="sm" onClick={reseed}>
                Load it
              </Button>
            }
          >
            Loading it replaces your edits below.
          </Callout>
        )}

        <SetupCard id="start" title="Get started" description="Five steps from a new project to quick UI changes. Skip any of them; you can come back.">
          <OnboardingCard slug={slug} />
        </SetupCard>

        <InitializeCard slug={slug} project={project} setup={setup} onByHand={() => navigate(paths.setup(slug, "environments"), { replace: true })} />
        {setup.state === "proposed" && setup.proposal && <ProposalCard proposal={setup.proposal} />}

        <SetupCard
          id="environments"
          title="Environments"
          description="One explore page per branch. The base branch's page is the board you have today; the others run the base flows against that branch's code, on this Mac."
          actions={
            <Button size="sm" icon="plus" onClick={() => edit((d) => ({ ...d, environments: [...d.environments, { id: "", title: "", branch: "", production: false, url: null }] }))}>
              Add environment
            </Button>
          }
        >
          <div className="setup-prod">
            <Switch
              checked={draft.productionData}
              onChange={(productionData) => edit((d) => ({ ...d, productionData }))}
              label="The app runs against production data"
              description="Every checkout runs against your .env, so a branch or a thread worktree can reach real accounts too. When on, every agent prompt says “only sign in and look; never create, edit, delete, send or pay”, element maps keep less text and mask emails and phone numbers, and Confirm doesn't start an explore unless you tick it."
            />
          </div>
          <ul className="setup-list">
            {draft.environments.map((env, i) => (
              <EnvironmentRow
                key={i}
                slug={slug}
                env={env}
                base={env.branch === baseBranch && draft.environments.findIndex((e) => e.branch === baseBranch) === i}
                errors={problems.env[i]}
                onChange={(patch) => edit((d) => ({ ...d, environments: d.environments.map((e, j) => (j === i ? { ...e, ...patch } : e)) }))}
                onRemove={() => edit((d) => ({ ...d, environments: d.environments.filter((_, j) => j !== i) }))}
              />
            ))}
          </ul>
        </SetupCard>

        <SetupCard
          id="roles"
          title="Roles"
          description="Who uses the app. The board groups each app's lanes into a band per role, in this order. A signed-in role gets a sign-in below: its flows read <ROLE>_EMAIL and <ROLE>_PASSWORD."
          actions={
            <Button size="sm" icon="plus" onClick={() => edit((d) => ({ ...d, roles: [...d.roles, { id: "", title: "", description: "", public: false, apps: [], home: null, signIn: null, accountHint: null, fresh: true }] }))}>
              Add role
            </Button>
          }
        >
          <ul className="setup-list">
            {draft.roles.map((role, i) => (
              <RoleRow
                key={i}
                role={role}
                apps={project.apps}
                errors={problems.role[i]}
                first={i === 0}
                last={i === draft.roles.length - 1}
                onChange={(patch) => edit((d) => ({ ...d, roles: d.roles.map((r, j) => (j === i ? { ...r, ...patch } : r)) }))}
                onMove={(by) =>
                  edit((d) => {
                    const roles = [...d.roles];
                    const [r] = roles.splice(i, 1);
                    roles.splice(i + by, 0, r);
                    return { ...d, roles };
                  })
                }
                onRemove={() => edit((d) => ({ ...d, roles: d.roles.filter((_, j) => j !== i) }))}
              />
            ))}
          </ul>
        </SetupCard>

        <SetupCard id="sign-ins" title="Sign-ins" description="An email and password per signed-in role, so one flow per role reaches that role's screens without signing up new accounts. Kept on this Mac in vibeboard's data folder (only you can read it), never in the repo. Passwords are never shown again and are hidden from run logs.">
          {signedIn.length === 0 ? (
            <p className="setup-empty">No signed-in roles. Add one under Roles when parts of the app need a sign-in.</p>
          ) : accountsError ? (
            <ErrorState size="compact" error={accountsError} onRetry={loadAccounts} />
          ) : !accounts ? (
            <SkeletonText lines={4} />
          ) : (
            <div className="accounts">
              {signedIn.map((r) => {
                const saved = accounts.find((a) => a.id === r.id);
                const apps = r.apps.filter((a) => project.apps.some((x) => x.id === a));
                return (
                  <AccountRow
                    key={r.id}
                    slug={slug}
                    account={saved ?? { id: r.id, title: r.title || r.id, description: r.description, apps, source: "local", email: null, hasPassword: false, ready: false, env: accountEnv(r.id), updatedAt: null }}
                    create={saved ? undefined : { title: r.title.trim() || r.id, description: r.description.trim(), apps }}
                    hint={r.accountHint}
                    onSaved={(a) => setAccounts((list) => [...(list ?? []).filter((x) => x.id !== a.id), a])}
                  />
                );
              })}
            </div>
          )}
          {signedIn.length > 0 && <SeedWithAI slug={slug} onSeeded={loadAccounts} />}
          <SignUpRow slug={slug} setup={setup} productionData={draft.productionData} />
        </SetupCard>

        <LocalEnvCard slug={slug} productionData={draft.productionData} />
        <DatabaseSection slug={slug} />

        <SetupCard id="budget" title="Explore budget" description="How many new screens one Explore may capture, highest-value first. Everything else it finds waits on the board as “Not explored yet”, to continue later.">
          <BudgetField value={draft.budget} onChange={(budget) => edit((d) => ({ ...d, budget }))} label="New screens per Explore" />
        </SetupCard>

        <ConfirmCard slug={slug} baseBranch={baseBranch} setup={setup} draft={draft} problems={problems.list} onSaved={() => (setDirty(false), setNewer(false))} />
      </div>
    </div>
  );
}

function headline(setup: ProjectSetup): ReactNode {
  switch (setup.state) {
    case "new":
      return "Initialize first: T3 reads the repo and proposes roles, environments and routes to explore. Or set it up by hand below.";
    case "initializing":
      return "T3 is reading the repo. Its proposal fills in the sections below; you can start on them meanwhile.";
    case "proposed":
      return "Review T3's proposal, add a sign-in per role, then confirm at the end.";
    case "ready":
      return setup.confirmedAt ? (
        <>
          Set up <RelativeTime date={setup.confirmedAt} />. Change anything, then save at the end.
        </>
      ) : (
        "This project works without a setup. Running one adds environment pages, role bands and a list of screens to explore next."
      );
  }
}

function SetupCard({ id, title, description, actions, children, className }: { id: SetupSection; title: ReactNode; description?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <section className={cx("set-card setup-card", className)} id={`setup-${id}`} aria-labelledby={`setup-${id}-title`}>
      <header className="set-card__head">
        <div className="set-card__id">
          <h3 className="set-card__title" id={`setup-${id}-title`}>
            {title}
          </h3>
          {description && <p className="set-card__desc">{description}</p>}
        </div>
        {actions && <div className="set-card__actions">{actions}</div>}
      </header>
      {children}
    </section>
  );
}

// ---------------------------------------------------------------- initialize

function InitializeCard({ slug, project, setup, onByHand }: { slug: string; project: ProjectSummary; setup: ProjectSetup; onByHand: () => void }) {
  const catalog = useCatalog();
  const settings = useSettings().data;
  const [model, setModel] = useState<ModelSelection | null>(settings?.t3.defaultModel ?? null);
  const [launching, setLaunching] = useState(false);
  const { data: task } = useTask(setup.initTaskId);
  const initialize = async () => {
    setLaunching(true);
    const t = await action(() => api.initializeProject(slug, { model }), { success: "T3 is reading the repo" });
    setLaunching(false);
    if (!t) return;
    upsertTask(t);
    void loadSetup(slug);
  };
  // The last init ended without a proposal (the setup is back to "new").
  const fruitless = setup.state === "new" && task && ["failed", "discarded", "no-changes"].includes(task.state);
  return (
    <SetupCard id="initialize" title="Initialize" description="A read-only T3 task reads the repo: auth and roles, routes, branches, deploy config, and where test accounts come from. It proposes the sections below. It never edits files, runs the app or copies a password.">
      {setup.state === "initializing" ? (
        <InitTask slug={slug} task={task} />
      ) : (
        <>
          {setup.state === "ready" && !setup.confirmedAt && (
            <Callout tone="info" title="Optional for this project">
              It was added before setup existed and works as it is: its roles come from your sign-in accounts. Run setup to get environment pages, role bands and routes to explore.
            </Callout>
          )}
          {fruitless && (
            <Callout tone="error" title={`Task #${task.number} ended without a proposal`}>
              {task.error ?? "No setup proposal was submitted."} <Link to={paths.task(slug, task.number)}>Open the task</Link>
            </Callout>
          )}
          <div className="setup-init">
            <ModelPicker value={model} onChange={setModel} catalog={catalog} allowDefault defaultLabel="T3 default" label="Model" />
            <Button variant={setup.state === "new" ? "primary" : "secondary"} icon="sparkle" loading={launching} onClick={() => void initialize()}>
              {setup.state === "new" ? "Initialize with T3" : setup.state === "proposed" ? "Propose again" : "Run setup with T3"}
            </Button>
            {setup.state === "new" && (
              <Button variant="ghost" onClick={onByHand}>
                Set up by hand
              </Button>
            )}
          </div>
        </>
      )}
      {(setup.state === "new" || setup.state === "initializing") && <McpRow projectId={project.id} />}
      {project.screens === 0 && <CaptureAllRow slug={slug} />}
    </SetupCard>
  );
}

function InitTask({ slug, task }: { slug: string; task: Task | null }) {
  if (!task) return <LoadingState label="Starting the setup thread…" size="compact" />;
  const latest = task.thread?.latestMessage?.text;
  return (
    <div className="setup-task">
      <div className="setup-task__top">
        <TaskStateChip state={task.state} />
        <span className="setup-task__title">{task.title}</span>
        <span className="setup-task__actions">
          {task.thread?.link && (
            <a className="btn btn--secondary btn--sm" href={task.thread.link}>
              <span className="btn__label">Open in T3</span>
              <Icon name="arrow-up-right" size={14} className="btn__icon" />
            </a>
          )}
          <Link to={paths.task(slug, task.number)} className="btn btn--ghost btn--sm">
            <span className="btn__label">Thread #{task.number}</span>
          </Link>
        </span>
      </div>
      {latest && <p className="setup-task__latest">{latest}</p>}
      {task.state === "needs-you" && <Callout tone="warning">The agent is waiting on you: answer it in T3 or on the task's page.</Callout>}
    </div>
  );
}

/** The init task submits with the vibeboard MCP tool submit_setup: offer to install it when no client has it. */
function McpRow({ projectId }: { projectId: string }) {
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState<Record<string, "busy" | "done" | undefined>>({});
  useEffect(() => {
    let live = true;
    api.mcpInfo().then(
      (info) => live && setMissing(!info.installed.some((c) => c.present)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  if (!missing) return null;
  return (
    <div className="setup-row">
      <Icon name="plug" size={16} />
      <span className="setup-row__text">The setup task hands in its proposal through the vibeboard MCP tools. Install them for your agent:</span>
      <span className="setup-row__actions">
        {(["claude-code", "codex", "claude-desktop"] as const).map((c) => (
          <Button
            key={c}
            size="sm"
            icon={busy[c] === "done" ? "check" : undefined}
            loading={busy[c] === "busy"}
            disabled={busy[c] === "done"}
            onClick={async () => {
              setBusy((b) => ({ ...b, [c]: "busy" }));
              const ok = await action(() => api.installMcp(c, projectId), { success: "MCP installed" });
              setBusy((b) => ({ ...b, [c]: ok ? "done" : undefined }));
            }}
          >
            {c === "claude-code" ? "Claude Code" : c === "codex" ? "Codex" : "Claude Desktop"}
          </Button>
        ))}
      </span>
    </div>
  );
}

/** A repo that already has flows can fill the board right away (Capture all), setup or not. */
function CaptureAllRow({ slug }: { slug: string }) {
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState<number | null>(null);
  return (
    <div className="setup-row">
      <Icon name="play" size={16} />
      <span className="setup-row__text">{queued === null ? "Already have Maestro or Playwright flows? Run them now to fill the board." : queued ? `${plural(queued, "run")} queued.` : "No flows found yet: Explore writes some once setup is confirmed."}</span>
      <span className="setup-row__actions">
        {queued ? (
          <Link to={paths.projectRuns(slug)} className="btn btn--ghost btn--sm">
            <span className="btn__label">Follow the runs</span>
            <Icon name="arrow-right" size={14} className="btn__icon" />
          </Link>
        ) : (
          queued === null && (
            <Button
              size="sm"
              icon="play"
              loading={busy}
              onClick={async () => {
                setBusy(true);
                // The /explore route: "Capture all" (every flow of every app).
                const runs = await action(() => api.explore(slug));
                setBusy(false);
                if (runs) setQueued(runs.length);
              }}
            >
              Capture all
            </Button>
          )
        )}
      </span>
    </div>
  );
}

function ProposalCard({ proposal }: { proposal: SetupProposal }) {
  const signedIn = proposal.roles.filter((r) => !r.public);
  return (
    <section className="set-card setup-proposal" aria-labelledby="setup-proposal-title">
      <header className="set-card__head">
        <div className="set-card__id">
          <h3 className="set-card__title" id="setup-proposal-title">
            <Icon name="sparkle" size={16} /> T3's proposal
          </h3>
          <p className="set-card__desc">
            Submitted <RelativeTime date={proposal.submittedAt} />. It fills in the sections below: change anything, then confirm at the end.
          </p>
        </div>
      </header>
      {proposal.summary && <p className="setup-proposal__summary">{proposal.summary}</p>}
      <ul className="setup-proposal__facts">
        <li>
          <Icon name="git-branch" size={14} />
          {plural(proposal.environments.length, "environment")}
          {proposal.environments.length > 0 && <span className="muted">: {proposal.environments.map((e) => e.id + (e.production ? " (production)" : "")).join(", ")}</span>}
        </li>
        <li>
          <Icon name="users" size={14} />
          {plural(signedIn.length, "signed-in role")}
          {signedIn.length > 0 && <span className="muted">: {signedIn.map((r) => r.title).join(", ")}</span>}
        </li>
        <li>
          <Icon name="compass" size={14} />
          {plural(proposal.routes.length, "route")} to explore
        </li>
        {proposal.productionData && (
          <li className="setup-proposal__warn">
            <Icon name="warning" size={14} />
            Runs against production data
          </li>
        )}
      </ul>
      {proposal.notes.length > 0 && (
        <details className="setup-proposal__notes">
          <summary>{plural(proposal.notes.length, "note")} for agents</summary>
          <ul>
            {proposal.notes.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- environments and roles

function EnvironmentRow({ slug, env, base, errors, onChange, onRemove }: { slug: string; env: SetupEnvironment; base: boolean; errors?: Problems["env"][number]; onChange: (patch: Partial<SetupEnvironment>) => void; onRemove: () => void }) {
  return (
    <li className="setup-item">
      <header className="setup-item__head">
        <span className="setup-item__title">{env.title || env.id || "New environment"}</span>
        {base && (
          <Badge tone="neutral" variant="outline" size="sm" title="The project's base branch: its page is the board you have today">
            Base
          </Badge>
        )}
        {env.production && (
          <Badge tone="needs" size="sm">
            PROD
          </Badge>
        )}
        <span className="setup-item__actions">{!base && <IconButton icon="trash" label={`Remove ${env.title || env.id || "this environment"}`} size="sm" onClick={onRemove} />}</span>
      </header>
      <div className="setup-item__grid">
        <BranchField
          slug={slug}
          size="sm"
          value={env.branch}
          disabled={base}
          error={errors?.branch}
          onChange={(branch) => onChange(env.id === envIdFrom(env.branch) || !env.id ? { branch, id: envIdFrom(branch) } : { branch })}
          hint={errors?.branch ? undefined : base ? "The base branch (vibeboard.config.json)." : `${env.branch || "Its"} code, run locally against your .env (not the deployed site).`}
        />
        <TextField label="Page id" size="sm" mono value={env.id} disabled={base} error={errors?.id} hint={errors?.id ? undefined : env.id ? `/explore/${env.id}` : undefined} onChange={(e) => onChange({ id: e.target.value.toLowerCase() })} spellCheck={false} autoComplete="off" />
        <TextField label="Title" size="sm" value={env.title} placeholder={env.id || "Staging"} onChange={(e) => onChange({ title: e.target.value })} />
        <TextField label="Deployed URL" size="sm" value={env.url ?? ""} placeholder="https://staging.example.com" error={errors?.url} onChange={(e) => onChange({ url: e.target.value.trim() || null })} spellCheck={false} autoComplete="off" />
      </div>
      <Switch size="sm" checked={env.production} onChange={(production) => onChange({ production })} label="Production environment" description="Every prompt on this page says flows only sign in and look." />
    </li>
  );
}

function RoleRow({
  role,
  apps,
  errors,
  first,
  last,
  onChange,
  onMove,
  onRemove,
}: {
  role: DraftRole;
  apps: ProjectSummary["apps"];
  errors?: Problems["role"][number];
  first: boolean;
  last: boolean;
  onChange: (patch: Partial<DraftRole>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const setApp = (id: string, on: boolean) => onChange({ apps: on ? [...role.apps, id] : role.apps.filter((a) => a !== id) });
  return (
    <li className="setup-item">
      <header className="setup-item__head">
        <span className="setup-item__title">{role.title || "New role"}</span>
        {!role.public && role.id && <code className="accounts__id">{accountEnv(role.id).email}</code>}
        <Badge tone={role.public ? "neutral" : "agent"} size="sm">
          {role.public ? "Public" : "Signed in"}
        </Badge>
        <span className="setup-item__actions">
          <IconButton icon="chevron-up" label="Move up" size="sm" disabled={first} onClick={() => onMove(-1)} />
          <IconButton icon="chevron-down" label="Move down" size="sm" disabled={last} onClick={() => onMove(1)} />
          {!role.public && <IconButton icon="trash" label={`Remove ${role.title || "this role"}`} size="sm" onClick={onRemove} />}
        </span>
      </header>
      <div className="setup-item__grid">
        <TextField
          label="Name"
          size="sm"
          value={role.title}
          error={errors?.title}
          placeholder={role.public ? "Public" : "Gym owner"}
          onChange={(e) => onChange(role.fresh ? { title: e.target.value, id: roleIdFrom(e.target.value) } : { title: e.target.value })}
        />
        <TextField label="Home route" size="sm" mono value={role.home ?? ""} placeholder="/dashboard" onChange={(e) => onChange({ home: e.target.value })} hint="Where it lands after signing in." spellCheck={false} />
        {role.fresh && (
          <TextField label="Role id" size="sm" mono value={role.id} error={errors?.id} onChange={(e) => onChange({ id: e.target.value.toLowerCase() })} hint={errors?.id ? undefined : "Its sign-in env vars and the board's role filter use it."} spellCheck={false} autoComplete="off" className="setup-item__span" />
        )}
        <TextArea label="Who it is" className="setup-item__span" value={role.description} minRows={1} maxRows={4} placeholder="Owns a gym with an active licence; sees the dashboard, members and billing" onChange={(e) => onChange({ description: e.target.value })} />
        {!role.public && (
          <>
            <TextField label="How to sign in" size="sm" value={role.signIn ?? ""} placeholder="email + password at /auth/login" onChange={(e) => onChange({ signIn: e.target.value })} hint="Never a password." />
            <TextField label="Where test accounts come from" size="sm" value={role.accountHint ?? ""} placeholder="prisma/seed.ts creates admin1@example.com" onChange={(e) => onChange({ accountHint: e.target.value })} />
          </>
        )}
      </div>
      {apps.length > 1 && (
        <fieldset className="setup-apps">
          <legend>Apps {role.apps.length === 0 && <span className="muted">· none ticked: every app</span>}</legend>
          {apps.map((a) => (
            <Checkbox key={a.id} checked={role.apps.includes(a.id)} onChange={(on) => setApp(a.id, on)} label={a.title} />
          ))}
        </fieldset>
      )}
    </li>
  );
}

// ---------------------------------------------------------------- confirm

function ConfirmCard({ slug, baseBranch, setup, draft, problems, onSaved }: { slug: string; baseBranch: string; setup: ProjectSetup; draft: Draft; problems: string[]; onSaved: () => void }) {
  const proposal = setup.state === "proposed" ? setup.proposal : null;
  const [seedRoutes, setSeedRoutes] = useState(true);
  const [addNotes, setAddNotes] = useState(true);
  // Exploring starts by itself only for a fresh setup without production data; anything else needs a tick.
  const [exploreTick, setExploreTick] = useState<boolean | null>(null);
  const explore = exploreTick ?? (!draft.productionData && !setup.confirmedAt && setup.state !== "ready");
  useEffect(() => {
    if (draft.productionData) setExploreTick(null);
  }, [draft.productionData]);
  const [busy, setBusy] = useState<"save" | "confirm" | null>(null);
  const confirmed = !!setup.confirmedAt;

  const save = async () => {
    setBusy("save");
    const saved = await action(() => api.saveSetup(slug, { roles: strip(draft.roles), environments: draft.environments, budget: draft.budget, productionData: draft.productionData }), { success: "Setup saved" });
    setBusy(null);
    if (!saved) return;
    onSaved();
    void loadSetup(slug);
  };
  const confirm = async () => {
    setBusy("confirm");
    const input: SetupConfirm = {
      roles: strip(draft.roles),
      environments: draft.environments,
      budget: draft.budget,
      productionData: draft.productionData,
      // Only a proposal waiting for review seeds the frontier and the memory.
      routes: proposal && seedRoutes ? proposal.routes : [],
      notes: proposal && addNotes ? proposal.notes : [],
      explore,
    };
    const saved = await action(() => api.confirmSetup(slug, input));
    setBusy(null);
    if (!saved) return;
    onSaved();
    void loadSetup(slug);
    toast.success(explore ? `Set up: exploring ${baseBranch}` : confirmed ? "Setup saved" : "Set up");
    if (explore || !confirmed) navigate(paths.board(slug));
  };

  return (
    <section className="set-card setup-confirm" aria-label="Confirm">
      {proposal && (proposal.routes.length > 0 || proposal.notes.length > 0) && (
        <div className="setup-confirm__opts">
          {proposal.routes.length > 0 && <Checkbox checked={seedRoutes} onChange={setSeedRoutes} label={`List T3's ${plural(proposal.routes.length, "route")} as “Not explored yet”`} description="On the base page, for Continue exploring." />}
          {proposal.notes.length > 0 && <Checkbox checked={addNotes} onChange={setAddNotes} label={`Add T3's ${plural(proposal.notes.length, "note")} to the project memory`} description="Given to every agent vibeboard starts on this project." />}
        </div>
      )}
      <Checkbox
        checked={explore}
        onChange={setExploreTick}
        label={draft.productionData ? "Explore against production data" : `Start exploring ${baseBranch}`}
        description={`An Explore task captures up to ${draft.budget} new screens on the ${baseBranch} page${draft.productionData ? ". It signs in to real accounts: it only signs in and looks" : ""}.`}
      />
      {problems.length > 0 && (
        <Callout tone="error" title={`Fix ${plural(problems.length, "problem")} first`}>
          <ul className="wiz__problems">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Callout>
      )}
      <div className="setup-confirm__actions">
        {!confirmed && (
          <Button variant="ghost" loading={busy === "save"} disabled={!!busy || problems.length > 0} onClick={() => void save()}>
            Save draft
          </Button>
        )}
        <Button variant="primary" size="lg" icon={explore ? "compass" : "check"} loading={busy === "confirm"} disabled={!!busy || problems.length > 0} onClick={() => void confirm()}>
          {explore ? "Confirm & start exploring" : confirmed ? "Save setup" : "Confirm setup"}
        </Button>
      </div>
    </section>
  );
}
