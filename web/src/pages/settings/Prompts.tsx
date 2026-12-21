// Settings → Prompts: the templates vibeboard sends to T3, edited in place with the variable list,
// a live preview filled from a real comment, model · variant · runtime mode, scope, reset.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ModelSelection, PromptName, PromptTemplate, RuntimeMode } from "../../../../src/shared/types";
import { isApprovalOnly } from "../../../../src/shared/types";
import { api, errorMessage } from "../../api";
import { useCatalog, useComments, useProjects } from "../../state";
import { Badge, Button, ConfirmDialog, EmptyState, ErrorState, Icon, ModelPicker, Segmented, Select, Skeleton, SkeletonText, Tooltip, cx, toast, useIsPhone, type Tone } from "../../ui";
import { RUNTIME_MODES } from "../../task/ThreadPanel";

const SOURCE: Record<PromptTemplate["source"], { label: string; tone: Tone; title: string }> = {
  default: { label: "Default", tone: "neutral", title: "Built into vibeboard" },
  machine: { label: "Machine", tone: "agent", title: "Your override for every project (~/.vibeboard)" },
  project: { label: "Project", tone: "fresh", title: "This project's override (<repo>/.vibeboard/prompts/<name>.md, committed)" },
};

interface Draft {
  body: string;
  model: ModelSelection | null;
  runtimeMode: RuntimeMode | null;
  scope: "machine" | "project";
}

const draftOf = (t: PromptTemplate): Draft => ({ body: t.body, model: t.model, runtimeMode: t.runtimeMode, scope: t.source === "project" ? "project" : "machine" });
const sameDraft = (a: Draft, b: Draft) => a.body === b.body && JSON.stringify(a.model) === JSON.stringify(b.model) && a.runtimeMode === b.runtimeMode && a.scope === b.scope;

/** Ask before leaving with unsaved changes (tab close / reload). */
function useBeforeUnload(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [active]);
}

export function PromptsSection({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) {
  const phone = useIsPhone();
  const { data: projects } = useProjects();
  const catalog = useCatalog();
  const [project, setProject] = useState<string>("");
  const slug = project || projects?.[0]?.slug || "";
  const [list, setList] = useState<{ status: "loading" | "ready" | "error"; data: PromptTemplate[]; error?: string }>({ status: "loading", data: [] });
  const [reloadKey, setReloadKey] = useState(0);
  const [selected, setSelected] = useState<PromptName>("comment");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pending, setPending] = useState<(() => void) | null>(null);
  const [saving, setSaving] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!slug) return;
    let live = true;
    api
      .prompts(slug)
      .then((data) => live && setList({ status: "ready", data }))
      .catch((err) => live && setList((l) => ({ ...l, status: "error", error: errorMessage(err) })));
    return () => {
      live = false;
    };
  }, [slug, reloadKey]);

  const tpl = list.data.find((t) => t.name === selected) ?? null;
  useEffect(() => {
    if (tpl) setDraft(draftOf(tpl));
    // reset the draft when the template (or its saved version) changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tpl?.name, tpl?.updatedAt, tpl?.source, slug]);

  const dirty = !!(tpl && draft && !sameDraft(draft, draftOf(tpl)));
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useBeforeUnload(dirty);

  const guard = (fn: () => void) => (dirty ? setPending(() => fn) : fn());

  const insertVar = (name: string) => {
    const ta = taRef.current;
    if (!draft) return;
    const token = `{{${name}}}`;
    const start = ta?.selectionStart ?? draft.body.length;
    const end = ta?.selectionEnd ?? start;
    const body = draft.body.slice(0, start) + token + draft.body.slice(end);
    setDraft({ ...draft, body });
    requestAnimationFrame(() => {
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const save = async () => {
    if (!draft || !tpl) return;
    setSaving(true);
    try {
      const next = await api.savePrompt(tpl.name, { body: draft.body, scope: draft.scope, project: draft.scope === "project" ? slug : undefined, model: draft.model, runtimeMode: isApprovalOnly(tpl.name) ? null : draft.runtimeMode });
      setList((l) => ({ ...l, data: l.data.map((t) => (t.name === next.name ? next : t)) }));
      toast.success(`Saved “${tpl.title}”`, undefined);
    } catch (err) {
      toast.error("Couldn't save the template", err);
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    if (!tpl) return;
    setResetting(true);
    try {
      const scope = tpl.source === "project" ? "project" : "machine";
      const next = await api.resetPrompt(tpl.name, scope, scope === "project" ? slug : undefined);
      setList((l) => ({ ...l, data: l.data.map((t) => (t.name === next.name ? next : t)) }));
      setDraft(draftOf(next));
      toast.success(`“${tpl.title}” reset to ${next.source === "default" ? "the default" : `the ${next.source} version`}`);
    } catch (err) {
      toast.error("Couldn't reset the template", err);
    } finally {
      setResetting(false);
      setResetOpen(false);
    }
  };

  if (list.status === "error" && list.data.length === 0) return <ErrorState title="Couldn't load the templates" error={list.error} onRetry={() => setReloadKey((k) => k + 1)} />;

  return (
    <div className="prompts">
      <div className="prompts__bar">
        <Select
          size="sm"
          label="Project"
          value={slug}
          onChange={(e) => {
            const v = e.target.value;
            guard(() => setProject(v));
          }}
          options={(projects ?? []).map((p) => ({ value: p.slug, label: p.name }))}
          hint="Project overrides and the preview use this project."
          className="prompts__project"
        />
      </div>

      <div className="prompts__layout">
        <nav className="prompts__list" aria-label="Templates">
          {list.status === "loading" && list.data.length === 0
            ? Array.from({ length: 8 }, (_, i) => <Skeleton key={i} height={52} radius={10} />)
            : list.data.map((t) => (
                <button
                  key={t.name}
                  type="button"
                  className={cx("prompts__item", t.name === selected && "is-selected")}
                  aria-current={t.name === selected ? "true" : undefined}
                  onClick={() => t.name !== selected && guard(() => setSelected(t.name))}
                >
                  <span className="prompts__item-top">
                    <span className="prompts__item-title">{t.title}</span>
                    {t.name === selected && dirty && <span className="prompts__dirty" aria-label="unsaved changes" />}
                    <Badge tone={SOURCE[t.source].tone} size="sm" title={SOURCE[t.source].title}>
                      {SOURCE[t.source].label}
                    </Badge>
                  </span>
                  <span className="prompts__item-name mono">{t.name}</span>
                </button>
              ))}
        </nav>

        {!tpl || !draft ? (
          <div className="prompts__editor">
            <SkeletonText lines={4} />
            <Skeleton height={320} radius={12} />
          </div>
        ) : (
          <div className="prompts__editor">
            <header className="prompts__head">
              <div>
                <h3 className="prompts__title">
                  {tpl.title}
                  <Badge tone={SOURCE[tpl.source].tone} title={SOURCE[tpl.source].title}>
                    {SOURCE[tpl.source].label}
                  </Badge>
                </h3>
                <p className="prompts__desc">{tpl.description}</p>
              </div>
            </header>

            <div className="prompts__launch">
              <div className="prompts__launch-item">
                <span className="prompts__k">Model · variant</span>
                <ModelPicker size="sm" value={draft.model} onChange={(m) => setDraft({ ...draft, model: m })} catalog={catalog} allowDefault defaultLabel="T3 default" label={`Model for ${tpl.title}`} />
              </div>
              <div className="prompts__launch-item">
                {isApprovalOnly(tpl.name) ? (
                  <>
                    <span className="prompts__k">Runtime mode</span>
                    <span className="prompts__fixed" title="These threads work in the main checkout, so the agent asks before it changes a file.">
                      <Icon name="lock" size={13} />
                      Always asks first (main checkout)
                    </span>
                  </>
                ) : (
                  <Select
                    size="sm"
                    label="Runtime mode"
                    value={draft.runtimeMode ?? ""}
                    onChange={(e) => setDraft({ ...draft, runtimeMode: (e.target.value || null) as RuntimeMode | null })}
                    options={[{ value: "", label: "T3 default" }, ...RUNTIME_MODES.map((r) => ({ value: r.value, label: r.label }))]}
                  />
                )}
              </div>
              <div className="prompts__launch-item">
                <span className="prompts__k">Save for</span>
                <Segmented<"machine" | "project">
                  size="sm"
                  label="Scope"
                  value={draft.scope}
                  onChange={(scope) => setDraft({ ...draft, scope })}
                  items={[
                    { id: "machine", label: "Every project", icon: "cpu", title: "~/.vibeboard: every project on this machine" },
                    { id: "project", label: projects?.find((p) => p.slug === slug)?.name ?? "This project", icon: "folder", title: "<repo>/.vibeboard/prompts/<name>.md: committed with the project" },
                  ]}
                />
              </div>
            </div>

            <div className={cx("prompts__work", phone && "is-stacked")}>
              <div className="prompts__body">
                <label className="prompts__k" htmlFor={`tpl-${tpl.name}`}>
                  Template
                </label>
                <textarea
                  id={`tpl-${tpl.name}`}
                  ref={taRef}
                  className="textarea textarea--mono prompts__ta"
                  value={draft.body}
                  spellCheck={false}
                  onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                  rows={18}
                />
                <div className="prompts__vars" aria-label="Variables: click to insert">
                  <span className="prompts__k">Variables · click to insert</span>
                  <ul>
                    {tpl.variables.map((v) => (
                      <li key={v.name}>
                        <Tooltip label={`${v.description}. e.g. ${v.example}`}>
                          <button type="button" className={cx("prompts__var", draft.body.includes(`{{${v.name}}}`) && "is-used")} onClick={() => insertVar(v.name)}>
                            {`{{${v.name}}}`}
                          </button>
                        </Tooltip>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
              <Preview name={tpl.name} slug={slug} body={draft.body} />
            </div>

            <footer className="prompts__foot">
              <Button variant="ghost" icon="undo" disabled={tpl.source === "default"} onClick={() => setResetOpen(true)}>
                Reset to default
              </Button>
              {dirty && (
                <Button variant="ghost" onClick={() => setDraft(draftOf(tpl))}>
                  Discard changes
                </Button>
              )}
              <span className="prompts__foot-spacer" />
              {dirty && <span className="prompts__unsaved">Unsaved changes</span>}
              <Button variant="primary" icon="check" disabled={!dirty || !draft.body.trim()} loading={saving} onClick={() => void save()}>
                Save {draft.scope === "project" ? "for this project" : "for every project"}
              </Button>
            </footer>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={!!pending}
        onClose={() => setPending(null)}
        onConfirm={() => {
          const fn = pending;
          setPending(null);
          if (tpl) setDraft(draftOf(tpl));
          fn?.();
        }}
        danger
        title="Discard your changes?"
        confirmLabel="Discard"
      >
        “{tpl?.title}” has unsaved changes.
      </ConfirmDialog>
      <ConfirmDialog open={resetOpen} onClose={() => setResetOpen(false)} onConfirm={() => void reset()} busy={resetting} danger title={`Reset “${tpl?.title}”?`} confirmLabel="Reset">
        {tpl?.source === "project" ? "This project's override is removed; the machine version or the default applies again." : "Your machine-wide override is removed and the built-in default applies again."}
      </ConfirmDialog>
    </div>
  );
}

function Preview({ name, slug, body }: { name: PromptName; slug: string; body: string }) {
  const comments = useComments(slug).data;
  const choices = useMemo(() => (comments ?? []).filter((c) => c.number > 0 && c.approval === "approved").slice(0, 30), [comments]);
  const [commentId, setCommentId] = useState<string>("");
  const cid = commentId || choices[0]?.id || "";
  const [state, setState] = useState<{ text: string | null; error: string | null; loading: boolean }>({ text: null, error: null, loading: true });
  useEffect(() => {
    if (!slug) return;
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    const t = setTimeout(() => {
      api
        .previewPrompt(name, { project: slug, commentId: cid || undefined, body })
        .then((r) => live && setState({ text: r.text, error: null, loading: false }))
        .catch((err) => live && setState({ text: null, error: errorMessage(err), loading: false }));
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [name, slug, cid, body]);
  return (
    <div className="prompts__preview">
      <div className="prompts__preview-head">
        <span className="prompts__k">
          <Icon name="eye" size={13} /> Preview: exactly what T3 gets
        </span>
        {choices.length > 0 && (
          <Select
            size="sm"
            label="Fill from comment"
            hideLabel
            value={cid}
            onChange={(e) => setCommentId(e.target.value)}
            options={choices.map((c) => ({ value: c.id, label: `#${c.number} · ${c.text.slice(0, 48)}${c.text.length > 48 ? "…" : ""}` }))}
            className="prompts__preview-pick"
          />
        )}
      </div>
      {state.error ? (
        <ErrorState title="Preview failed" error={state.error} size="compact" />
      ) : state.text === null ? (
        <div className="prompts__preview-body">
          <SkeletonText lines={10} />
        </div>
      ) : state.text.trim() === "" ? (
        <EmptyState icon="file" title="Empty prompt" size="compact" />
      ) : (
        <pre className={cx("prompts__preview-body", state.loading && "is-stale")} aria-busy={state.loading}>
          {state.text}
        </pre>
      )}
    </div>
  );
}
