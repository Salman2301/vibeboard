// The project nav's "+" dialogs (owner). Each creates a page with api.createPage and opens it.
//   Explore page:   an environment (id, branch, production, deployed URL, budget)
//   Threads & PRs:  from a pull request, an issue, a T3 thread, a new ask, or an app like "issue-1902"
import { useMemo, useState, type FormEvent } from "react";
import type { Page, PageInput } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { navigate, paths } from "../router";
import { BranchField, BudgetField, ENV_ID, envIdFrom, urlProblem } from "../setup/fields";
import { usePages, useProject, useSetup, useTasks } from "../state";
import { Button, Callout, Dialog, Select, Switch, Tabs, TextArea, TextField, taskStateMeta } from "../ui";
import { closeNewPage, useShell, type NewPageTab } from "./shellStore";

/** Apps that are really one issue or PR (for example "issue-1902"): offered as work pages. */
export const WORK_APP = /^(issue|pr)-\d+$/;

/** Mounted once by AppLayout for owners on project routes; opened with openNewPage(kind). */
export function NewPageDialog({ slug }: { slug: string }) {
  const req = useShell((s) => s.newPage);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => {
    if (busy) return;
    setError(null);
    closeNewPage();
  };
  const create = async (input: PageInput) => {
    setBusy(true);
    setError(null);
    try {
      const page = await api.createPage(slug, input);
      closeNewPage();
      navigate(paths.page(slug, page));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Dialog open={req?.kind === "explore"} onClose={close} dismissible={!busy} size="md" icon="compass" title="New explore page" description="An environment branch with its own board: the base flows run against that branch's code.">
        {req?.kind === "explore" && <ExploreForm slug={slug} busy={busy} error={error} onCreate={create} onCancel={close} />}
      </Dialog>
      <Dialog open={req?.kind === "work"} onClose={close} dismissible={!busy} size="lg" icon="pull-request" title="New thread, PR or issue page" description="A board for one change: only the screens it touches, before and after.">
        {req?.kind === "work" && <WorkForm slug={slug} first={req.tab} busy={busy} error={error} onCreate={create} onCancel={close} />}
      </Dialog>
    </>
  );
}

interface FormProps {
  slug: string;
  busy: boolean;
  error: string | null;
  onCreate: (input: PageInput) => void;
  onCancel: () => void;
}

function Actions({ busy, disabled, label, onCancel }: { busy: boolean; disabled: boolean; label: string; onCancel: () => void }) {
  return (
    <div className="new-page__actions">
      <Button variant="ghost" onClick={onCancel} disabled={busy}>
        Cancel
      </Button>
      <Button type="submit" variant="primary" icon="plus" loading={busy} disabled={disabled}>
        {label}
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------- explore

function ExploreForm({ slug, busy, error, onCreate, onCancel }: FormProps) {
  const { data: setup } = useSetup(slug);
  const { data: pages } = usePages(slug);
  const [branch, setBranch] = useState("");
  const [id, setId] = useState("");
  const [idTouched, setIdTouched] = useState(false);
  const [title, setTitle] = useState("");
  const [production, setProduction] = useState(false);
  const [url, setUrl] = useState("");
  const [budget, setBudget] = useState<number | null>(null);
  const envId = idTouched ? id : envIdFrom(branch);
  const taken = pages?.some((p) => p.kind === "explore" && p.slug === envId);
  const idError = !envId ? null : !ENV_ID.test(envId) ? "Lower-case letters, digits and dashes." : taken ? `There is already an explore page "${envId}".` : null;
  const urlError = urlProblem(url);
  const ok = !!branch && !!envId && !idError && !urlError;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ok) return;
    onCreate({ kind: "explore", slug: envId, title: title.trim() || envId, branch, production, url: url.trim() || null, budget: budget ?? setup?.budget ?? 20 });
  };
  return (
    <form className="new-page" onSubmit={submit}>
      <div className="new-page__grid">
        <BranchField slug={slug} value={branch} onChange={setBranch} autoFocus placeholder="staging" hint={branch ? `${branch} code, run locally against your .env (not the deployed site).` : "A local or origin branch. Fetch is opt-in, from the page."} />
        <TextField label="Page id" mono value={envId} onChange={(e) => (setIdTouched(true), setId(e.target.value.toLowerCase()))} error={idError} hint={idError ? undefined : envId ? `/explore/${envId}` : "From the branch"} spellCheck={false} autoComplete="off" />
        <TextField label="Title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={envId || "Staging"} />
        <TextField label="Deployed URL" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://staging.example.com" error={urlError} hint={urlError ? undefined : "Informational: captures run locally."} autoComplete="off" spellCheck={false} />
      </div>
      <Switch checked={production} onChange={setProduction} label="Production environment" description="Every prompt on this page says flows only sign in and look." />
      <BudgetField value={budget ?? setup?.budget ?? 20} onChange={setBudget} />
      {error && <Callout tone="error" title="Couldn't create the page">{error}</Callout>}
      <Actions busy={busy} disabled={!ok} label="Create page" onCancel={onCancel} />
    </form>
  );
}

// ---------------------------------------------------------------- work (threads & PRs)

function WorkForm({ slug, first, busy, error, onCreate, onCancel }: FormProps & { first?: NewPageTab }) {
  const { data: project } = useProject(slug);
  const { data: pages } = usePages(slug);
  const { data: tasks } = useTasks(slug);
  const apps = useMemo(() => (project?.apps ?? []).filter((a) => WORK_APP.test(a.id)), [project]);
  const [tab, setTab] = useState<NewPageTab>(first === "app" && apps.length === 0 ? "pr" : (first ?? "pr"));
  const [pr, setPr] = useState("");
  const [issue, setIssue] = useState("");
  const [taskId, setTaskId] = useState("");
  const [ask, setAsk] = useState("");
  const [app, setApp] = useState("");

  // A thread belongs to at most one work page.
  const free = useMemo(() => {
    const taken = new Set((pages ?? []).flatMap((p: Page) => p.taskIds));
    return (tasks ?? []).filter((t) => t.kind !== "init" && !taken.has(t.id));
  }, [tasks, pages]);
  const pickedApp = app || apps[0]?.id || "";
  const pickedTask = taskId || free[0]?.id || "";

  const input: PageInput | null =
    tab === "pr" ? (pr.trim() ? { kind: "work", pr: pr.trim() } : null)
    : tab === "issue" ? (issue.trim() ? { kind: "work", issue: issue.trim() } : null)
    : tab === "task" ? (pickedTask ? { kind: "work", taskId: pickedTask } : null)
    : tab === "new" ? (ask.trim() ? { kind: "work", ask: ask.trim() } : null)
    : pickedApp ? { kind: "work", fromApp: pickedApp } : null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (input) onCreate(input);
  };
  const items: { id: NewPageTab; label: string }[] = [
    { id: "pr", label: "Pull request" },
    { id: "issue", label: "Issue" },
    { id: "task", label: "T3 thread" },
    { id: "new", label: "New" },
    ...(apps.length ? [{ id: "app" as const, label: "From an app" }] : []),
  ];
  return (
    <form className="new-page" onSubmit={submit}>
      <Tabs items={items} value={tab} onChange={setTab} label="Create from" idPrefix="new-page" size="sm" />
      <div className="new-page__panel" role="tabpanel" id={`new-page-${tab}`} aria-labelledby={`new-page-tab-${tab}`}>
        {tab === "pr" && (
          <TextField label="Pull request" value={pr} onChange={(e) => setPr(e.target.value)} autoFocus placeholder="2035 or https://github.com/owner/repo/pull/2035" hint="Read through T3 (else the gh CLI). Its scope starts from the files it changes." autoComplete="off" spellCheck={false} />
        )}
        {tab === "issue" && (
          <TextField label="Issue" value={issue} onChange={(e) => setIssue(e.target.value)} autoFocus placeholder="1902 or https://github.com/owner/repo/issues/1902" hint="Read with the gh CLI. Pick the screens it touches on the page." autoComplete="off" spellCheck={false} />
        )}
        {tab === "task" &&
          (free.length ? (
            <Select
              label="T3 thread"
              value={pickedTask}
              onChange={(e) => setTaskId(e.target.value)}
              options={free.map((t) => ({ value: t.id, label: `#${t.number} ${t.title} · ${taskStateMeta(t.state, t.kind).label}` }))}
              hint="Its screens and tries become the page's scope."
            />
          ) : (
            <p className="new-page__none">Every thread already has a page (comment and ask threads get one by themselves).</p>
          ))}
        {tab === "new" && <TextArea label="What should change?" value={ask} onChange={(e) => setAsk(e.target.value)} autoFocus minRows={3} placeholder="Add a remove-user action to the admin's user list" hint="Starts a T3 thread bound to the new page." />}
        {tab === "app" && (
          <Select
            label="App"
            value={pickedApp}
            onChange={(e) => setApp(e.target.value)}
            options={apps.map((a) => ({ value: a.id, label: `${a.title} (${a.id})` }))}
            hint="Its flows become the page's scope, and the app leaves the explore pages."
          />
        )}
      </div>
      {error && <Callout tone="error" title="Couldn't create the page">{error}</Callout>}
      <Actions busy={busy} disabled={!input} label={tab === "new" ? "Create and start" : "Create page"} onCancel={onCancel} />
    </form>
  );
}
