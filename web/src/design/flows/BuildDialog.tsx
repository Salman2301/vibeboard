// The Build dialog (docs/plans/design-canvas.md, "Build dialog"): which screen frames to build (the selected ones,
// else all of them), each with its screen id and the project app it builds into; UI only or Full stack; notes for the
// builder; the build annotations found on the frames; the model. Build saves pending edits, renders each frame to a
// PNG (stored as its snapshot too), uploads the PNGs as attachments and starts the `build` thread. The frames then
// show the build's state on their labels.
import { useMemo, useState } from "react";
import { DESIGN_PLATFORMS, walkNodes, type DesignBuildScope, type DesignFrame, type DesignPlatform } from "../../../../src/shared/design";
import type { AppInfo, Id, ModelSelection } from "../../../../src/shared/types";
import { api } from "../../api";
import { navigate, paths } from "../../router";
import { upsertTask, useCatalog, useProject, useT3 } from "../../state";
import { Button, Callout, Checkbox, Dialog, Icon, ModelPicker, Segmented, Select, TextArea, plural, toast } from "../../ui";
import { updateFrame } from "../ops";
import { framesInOrder, useDesign } from "../store";
import { flush, hasUnsaved } from "../sync";
import { setAiPrefs, useAi } from "./aiStore";
import { uploadSnapshot } from "./snapshots";

const MAX_BUILD_FRAMES = 24;

export const PLATFORM_LABEL: Record<DesignPlatform, string> = { ios: "iOS", android: "Android", web: "Web" };

/** Wait until every edit reached the daemon (true), or give up after `ms` (false). */
async function settle(ms: number): Promise<boolean> {
  await flush();
  const end = Date.now() + ms;
  while (hasUnsaved()) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 150));
  }
  return true;
}

interface Annotations {
  links: number;
  specs: number;
  components: string[];
  notes: number;
}

function annotationsOf(frames: DesignFrame[]): Annotations {
  const out: Annotations = { links: 0, specs: 0, components: [], notes: 0 };
  const comps = new Set<string>();
  for (const f of frames) {
    if (f.notes.trim()) out.notes++;
    for (const { node } of walkNodes(f.root)) {
      if (node.link) out.links++;
      if (node.spec && (node.spec.role || node.spec.action || node.spec.data || node.spec.notes)) out.specs++;
      if (node.component) comps.add(node.component);
    }
  }
  out.components = [...comps].sort();
  return out;
}

/** The app a frame builds into: its own appId when the project has it, else the first app of its platform. */
export function targetApp(frame: DesignFrame, apps: readonly AppInfo[]): AppInfo | null {
  return (frame.appId ? apps.find((a) => a.id === frame.appId) : undefined) ?? apps.find((a) => a.platform === frame.platform) ?? null;
}

type Phase = { step: "idle" } | { step: "saving" } | { step: "render"; done: number; total: number } | { step: "starting" };

export function BuildDialog({ frameIds, onClose }: { frameIds: string[]; onClose: () => void }) {
  const slug = useDesign((s) => s.slug);
  const frames = useDesign((s) => s.frames);
  const order = useDesign((s) => s.order);
  const { data: project } = useProject(slug);
  const t3 = useT3().data;
  const catalog = useCatalog();
  const savedModel = useAi((s) => s.prefs.model);
  const screens = useMemo(() => framesInOrder({ frames, order }).filter((f) => f.kind === "screen"), [frames, order]);
  const asked = useMemo(() => frameIds.filter((id) => frames[id]), [frameIds, frames]);
  const askedScreens = asked.filter((id) => frames[id]?.kind === "screen");
  const skippedKinds = asked.length - askedScreens.length;
  // The rows: the asked screens, else every screen frame. Checked: all of them, at most 24.
  const rows = askedScreens.length ? askedScreens.map((id) => frames[id]!).filter(Boolean) : screens;
  const [checked, setChecked] = useState<Set<string>>(() => new Set(rows.slice(0, MAX_BUILD_FRAMES).map((f) => f.id)));
  const [scope, setScope] = useState<DesignBuildScope>("ui");
  const [notes, setNotes] = useState("");
  const [model, setModel] = useState<ModelSelection | null>(savedModel);
  const [phase, setPhase] = useState<Phase>({ step: "idle" });
  const [error, setError] = useState<string | null>(null);

  const chosen = rows.filter((f) => checked.has(f.id));
  const apps = project?.apps ?? [];
  const notes1 = useMemo(() => annotationsOf(chosen), [chosen]);
  const missingPlatforms = DESIGN_PLATFORMS.filter((p) => chosen.some((f) => f.platform === p) && !apps.some((a) => a.platform === p));
  const busy = phase.step !== "idle";

  const toggle = (id: string, on: boolean) =>
    setChecked((s) => {
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const run = async () => {
    if (!slug || !chosen.length) return;
    setError(null);
    setPhase({ step: "saving" });
    try {
      if (!(await settle(10_000))) throw new Error("Couldn't save the latest edits. Check the connection and try again.");
      const ids = chosen.map((f) => f.id);
      const attachmentIds: Id[] = [];
      let unrendered = 0;
      for (let i = 0; i < ids.length; i++) {
        setPhase({ step: "render", done: i, total: ids.length });
        const f = useDesign.getState().frames[ids[i]!];
        if (!f) continue;
        try {
          const png = await uploadSnapshot(slug, f);
          const att = await api.uploadAttachment(slug, new File([png], `${f.screenId}.png`, { type: "image/png" }));
          attachmentIds.push(att.id);
        } catch {
          unrendered++;
        }
      }
      setPhase({ step: "starting" });
      const task = await api.buildDesign(slug, { frameIds: ids.filter((id) => useDesign.getState().frames[id]), scope, notes: notes.trim() || undefined, attachmentIds, model });
      upsertTask(task);
      setAiPrefs({ model });
      onClose();
      toast({
        title: `Build #${task.number} started`,
        body: `${plural(ids.length, "frame")}, ${scope === "full" ? "full stack" : "UI only"}.${unrendered ? ` ${unrendered} could not be rendered and go as HTML only.` : ""} The frames show its progress.`,
        tone: "agent",
        action: { label: "Open thread", onClick: () => navigate(paths.task(slug, task.number)) },
      });
    } catch (e) {
      setError((e as Error).message || "Couldn't start the build.");
      setPhase({ step: "idle" });
    }
  };

  const busyLabel = phase.step === "saving" ? "Saving…" : phase.step === "render" ? `Rendering ${phase.done + 1} of ${phase.total}…` : phase.step === "starting" ? "Starting…" : "";
  const over = chosen.length > MAX_BUILD_FRAMES;

  return (
    <Dialog
      open
      onClose={onClose}
      dismissible={!busy}
      size="lg"
      icon="zap"
      title="Build"
      description="A thread writes these screens in the real code, takes a screenshot of each and puts them next to the design."
      className="dz-build"
      footer={
        <>
          <ModelPicker value={model} onChange={setModel} catalog={catalog} size="sm" placement="top-start" className="dz-build__model" disabled={busy} />
          <span className="dz-build__spacer" />
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" icon="zap" loading={busy} disabled={!chosen.length || over || busy} onClick={() => void run()} data-autofocus>
            {busy ? busyLabel : chosen.length ? `Build ${plural(chosen.length, "frame")}` : "Build"}
          </Button>
        </>
      }
    >
      <div className="dz-build__body">
        {!rows.length ? (
          <Callout tone="info" title="No screens to build">
            Only screen frames are built. Set a frame's kind to Screen in the inspector.
          </Callout>
        ) : (
          <section className="dz-build__section">
            <h3 className="dz-build__h">
              Screens <span className="dz-build__count">{chosen.length} of {rows.length}</span>
            </h3>
            <ul className="dz-build__rows">
              {rows.map((f) => {
                const own = apps.filter((a) => a.platform === f.platform);
                const target = targetApp(f, apps);
                return (
                  <li key={f.id} className="dz-build__row">
                    <Checkbox checked={checked.has(f.id)} onChange={(on) => toggle(f.id, on)} disabled={busy} label={<span className="dz-build__name">{f.name}</span>} />
                    <code className="dz-build__sid" title="Screen id: the board screen it builds into">{f.screenId}</code>
                    <span className="dz-build__plat">{PLATFORM_LABEL[f.platform]}</span>
                    {own.length > 1 ? (
                      <Select
                        label="App"
                        hideLabel
                        size="sm"
                        className="dz-build__app"
                        value={target?.id ?? ""}
                        disabled={busy}
                        onChange={(e) => updateFrame(f.id, { appId: e.target.value || null })}
                        options={own.map((a) => ({ value: a.id, label: a.title }))}
                      />
                    ) : own.length === 1 ? (
                      <span className="dz-build__appname">{own[0]!.title}</span>
                    ) : (
                      <span className="dz-build__noapp">No {PLATFORM_LABEL[f.platform]} app yet</span>
                    )}
                  </li>
                );
              })}
            </ul>
            {over && <p className="dz-build__warn">A build takes at most {MAX_BUILD_FRAMES} frames. Untick some.</p>}
            {skippedKinds > 0 && <p className="dz-build__hint">{plural(skippedKinds, "component or note frame", "component or note frames")} in the selection {skippedKinds === 1 ? "is" : "are"} not built.</p>}
            {missingPlatforms.length > 0 && (
              <p className="dz-build__hint">
                <Icon name="info" size={12} /> The project has no {missingPlatforms.map((p) => PLATFORM_LABEL[p]).join(" or ")} app. Say in the notes if the builder should create one.
              </p>
            )}
          </section>
        )}

        <section className="dz-build__section">
          <h3 className="dz-build__h">What to build</h3>
          <Segmented<DesignBuildScope>
            label="Scope"
            value={scope}
            onChange={setScope}
            items={[
              { id: "ui", label: "UI only" },
              { id: "full", label: "Full stack" },
            ]}
          />
          <p className="dz-build__hint">{scope === "ui" ? "The screens with sample data. No API or database changes." : "The screens, the API and the database (schema, migrations, seed), wired together."}</p>
        </section>

        <section className="dz-build__section">
          <h3 className="dz-build__h">Found on the frames</h3>
          {notes1.links + notes1.specs + notes1.components.length + notes1.notes === 0 ? (
            <p className="dz-build__hint">No build notes yet. The builder works from the design alone. Add notes in the inspector's Build tab.</p>
          ) : (
            <ul className="dz-build__found">
              {notes1.links > 0 && <li>{plural(notes1.links, "prototype link")}</li>}
              {notes1.specs > 0 && <li>{plural(notes1.specs, "element with build notes", "elements with build notes")}</li>}
              {notes1.notes > 0 && <li>{plural(notes1.notes, "screen with notes", "screens with notes")}</li>}
              {notes1.components.length > 0 && <li>Components: {notes1.components.join(", ")}</li>}
            </ul>
          )}
        </section>

        <section className="dz-build__section">
          <TextArea label="Notes for the builder" placeholder="Stack choices, data rules, what to leave out…" value={notes} onChange={(e) => setNotes(e.target.value)} minRows={2} maxRows={6} disabled={busy} maxLength={4000} />
        </section>

        {t3 && !t3.connected && (
          <Callout tone="info" icon="plug" title="T3 is not connected">
            The build waits in the outbox and starts when T3 is back.
          </Callout>
        )}
        {error && (
          <Callout tone="error" title="Couldn't start the build">
            {error}
          </Callout>
        )}
      </div>
    </Dialog>
  );
}
