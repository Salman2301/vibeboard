// The design page's right panel (docs/plans/design-canvas.md, "Inspector"): Design, Prototype and Build tabs for the
// selection. Design (DesignTab.tsx) edits how it looks; Prototype says where a tap goes and which frame starts the
// flow; Build says what an element is, does and shows, and the frame's notes and route, in words the build thread
// reads. Guests see the values read-only.
import { useMemo, useState } from "react";
import { DESIGN_TRANSITIONS, MAX_NOTES, walkNodes, type DesignFrame, type DesignLink, type DesignSpec } from "../../../../src/shared/design";
import { Button, Switch, Tabs, cx } from "../../ui";
import { FrameStatusCard, useFrameStatus } from "../flows/FrameStatus";
import { select, updateFrame, updateNodes } from "../ops";
import { framesInOrder, useDesign } from "../store";
import { openOverlay } from "../uiStore";
import { useProjectDesign } from "./color";
import { DesignTab, screenIdError } from "./DesignTab";
import { MIXED, Row, Section, SelectField, TextInput, common, type Maybe, type Opt } from "./fields";
import { itemsOf, type Item } from "./inspect-model";
import "./panels.css";

type InspectorTab = "design" | "prototype" | "build";
const TAB_KEY = "vibeboard:design:inspector-tab";

export function Inspector() {
  const [tab, setTabState] = useState<InspectorTab>(() => {
    const t = localStorage.getItem(TAB_KEY);
    return t === "prototype" || t === "build" ? t : "design";
  });
  const setTab = (t: InspectorTab) => {
    setTabState(t);
    try {
      localStorage.setItem(TAB_KEY, t);
    } catch {
      /* private mode */
    }
  };
  const selection = useDesign((s) => s.selection);
  const frames = useDesign((s) => s.frames);
  const order = useDesign((s) => s.order);
  const readOnly = useDesign((s) => s.readOnly);
  const items = useMemo(() => itemsOf({ frames, order, selection }), [frames, order, selection]);
  const title = items.length === 0 ? "" : items.length === 1 ? (items[0]!.frame ? items[0]!.frame.name : items[0]!.node.name || items[0]!.node.type) : `${items.length} selected`;

  return (
    <div className="dzp-inspector">
      <Tabs
        size="sm"
        label="Inspector"
        className="dzp-tabs"
        value={tab}
        onChange={setTab}
        items={[
          { id: "design", label: "Design" },
          { id: "prototype", label: "Prototype" },
          { id: "build", label: "Build" },
        ]}
      />
      <div className="dzp-inspector__body">
        {items.length === 0 ? (
          <EmptyInspector tab={tab} />
        ) : (
          <fieldset className="dzp-fieldset" disabled={readOnly}>
            <div className="dzp-title" title={title}>
              <span className="dzp-title__kind">{items.length === 1 ? kindLabel(items[0]!) : "Selection"}</span>
              <span className="dzp-title__name">{title}</span>
            </div>
            {tab === "design" && <DesignTab items={items} />}
            {tab === "prototype" && <PrototypeTab items={items} />}
            {tab === "build" && <BuildTab items={items} />}
          </fieldset>
        )}
      </div>
    </div>
  );
}

function kindLabel(it: Item): string {
  if (it.frame) return "Frame";
  const n = it.node;
  if (n.component) return "Component";
  if (n.type === "box") return n.shape === "ellipse" ? "Ellipse" : n.shape === "rect" ? "Rectangle" : n.shape === "line" ? "Line" : n.children?.length ? (n.style.display === "flex" ? "Auto layout" : "Group") : "Box";
  return { text: "Text", image: "Image", icon: "Icon", svg: "Vector", input: "Field" }[n.type] ?? n.type;
}

function EmptyInspector({ tab }: { tab: InspectorTab }) {
  const count = useDesign((s) => s.order.length);
  const text =
    tab === "prototype"
      ? "Select a layer to link it to another frame. Press Play to try the flow."
      : tab === "build"
        ? "Select a frame or a layer to say what it does, what data it shows and how Build should treat it."
        : count
          ? "Select a frame or a layer to edit it."
          : "Draw a frame to start, or pick a template in Assets.";
  return <p className="dzp-empty">{text}</p>;
}

// ---------------------------------------------------------------- prototype

const TRANSITION_LABEL: Record<DesignLink["transition"], string> = { push: "Push", modal: "Modal", fade: "Fade", none: "Instant" };

function PrototypeTab({ items }: { items: Item[] }) {
  const all = useDesign((s) => s.frames);
  const order = useDesign((s) => s.order);
  const frames = useMemo(() => framesInOrder({ frames: all, order }), [all, order]);
  const nodes = items.filter((i) => !i.frame);
  const single = items.length === 1 ? items[0]! : null;
  return (
    <>
      {nodes.length > 0 && <LinkSection items={nodes} frames={frames} />}
      {single?.frame && <FlowSection frame={single.frame} frames={frames} />}
    </>
  );
}

function LinkSection({ items, frames }: { items: Item[]; frames: DesignFrame[] }) {
  const to = common(items, (i: Item) => i.node.link?.to ?? "");
  const transition = common(items, (i: Item) => i.node.link?.transition ?? "push");
  const own = new Set(items.map((i) => i.owner.id));
  const options: Opt<string>[] = [
    { value: "", label: "Nothing", group: "Action" },
    { value: "back", label: "Back", group: "Action" },
    ...frames.map((f) => ({ value: f.id, label: own.has(f.id) ? `${f.name} (this frame)` : f.name, group: "Go to frame" })),
  ];
  const put = (link: DesignLink | null) =>
    updateNodes(
      items.map((i) => i.id),
      (n) => {
        if (link) n.link = link;
        else delete n.link;
      },
    );
  const broken = to !== MIXED && to && to !== "back" && !frames.some((f) => f.id === to);
  return (
    <Section title="On tap">
      <SelectField title="On tap" value={(broken ? "" : to) as Maybe<string>} options={options} onChange={(v) => put(v ? { to: v, transition: transition === MIXED || !transition ? "push" : transition } : null)} />
      {broken && <p className="dzp-note dzp-note--warn">The frame it went to was deleted.</p>}
      {to !== "" && to !== MIXED && !broken && (
        <Row label="Transition">
          <SelectField
            title="Transition"
            className="dzp-grow"
            value={transition as Maybe<DesignLink["transition"]>}
            options={DESIGN_TRANSITIONS.map((t) => ({ value: t, label: TRANSITION_LABEL[t] }))}
            onChange={(t) => to && put({ to, transition: t })}
          />
        </Row>
      )}
    </Section>
  );
}

function FlowSection({ frame, frames }: { frame: DesignFrame; frames: DesignFrame[] }) {
  const links = useMemo(() => {
    const out: { id: string; name: string; to: string }[] = [];
    for (const { node } of walkNodes(frame.root)) {
      if (!node.link) continue;
      const target = node.link.to === "back" ? "Back" : (frames.find((f) => f.id === node.link!.to)?.name ?? "A deleted frame");
      out.push({ id: node.id, name: node.name || node.type, to: `${target} · ${TRANSITION_LABEL[node.link.transition]}` });
    }
    return out;
  }, [frame.root, frames]);
  return (
    <Section title="Flow">
      <Switch size="sm" checked={frame.start} label="First screen" description="Play starts here." onChange={(v) => updateFrame(frame.id, { start: v })} />
      {links.length ? (
        <ul className="dzp-links">
          {links.map((l) => (
            <li key={l.id}>
              <button type="button" className="dzp-links__item" onClick={() => select([l.id])}>
                <span className="dzp-links__from">{l.name}</span>
                <span className="dzp-links__to">→ {l.to}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="dzp-note">No links yet. Select a button and pick where a tap goes.</p>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- build

const ROLES = ["button", "link", "list", "list item", "form", "input", "tab bar", "navigation bar", "card", "chart", "image", "avatar", "toggle", "modal", "sheet", "header", "empty state"];

function BuildTab({ items }: { items: Item[] }) {
  const single = items.length === 1 ? items[0]! : null;
  const nodes = items.filter((i) => !i.frame);
  return (
    <>
      {single?.frame?.kind === "screen" && <FrameStatusSection frame={single.frame} />}
      {single?.frame && <FrameBuildSection frame={single.frame} />}
      {nodes.length > 0 && <SpecSection items={nodes} />}
    </>
  );
}

/** Where the frame's build stands (Not built yet, Building #n, Try ready, Built), with its next step and Build. */
function FrameStatusSection({ frame }: { frame: DesignFrame }) {
  const st = useFrameStatus(frame);
  const busy = st.kind === "building" || st.kind === "waiting" || st.kind === "needs";
  return (
    <Section
      title="Status"
      actions={
        !busy && (
          <Button size="sm" variant="ghost" icon="zap" onClick={() => openOverlay({ kind: "build", frameIds: [frame.id] })}>
            {st.kind === "draft" ? "Build" : "Build again"}
          </Button>
        )
      }
    >
      <FrameStatusCard frame={frame} />
    </Section>
  );
}

function FrameBuildSection({ frame }: { frame: DesignFrame }) {
  const [idError, setIdError] = useState<string | null>(null);
  const specs = useMemo(() => {
    let n = 0;
    for (const { node } of walkNodes(frame.root)) if (node.spec || node.component) n++;
    return n;
  }, [frame.root]);
  return (
    <Section title="Screen">
      <Row label="Screen id">
        <TextInput
          title="Screen id"
          className="dzp-grow"
          mono
          value={frame.screenId}
          error={idError}
          onCommit={(v) => {
            const err = screenIdError(frame, v);
            setIdError(err);
            if (!err) updateFrame(frame.id, { screenId: v.trim() });
          }}
        />
      </Row>
      <Row label="Route">
        <TextInput title="Route" className="dzp-grow" mono placeholder={frame.platform === "web" ? "/settings" : "Optional"} value={frame.route ?? ""} onCommit={(v) => updateFrame(frame.id, { route: v.trim() || null })} />
      </Row>
      <label className="dzp-label">Notes for the builder</label>
      <TextInput
        title="Notes for the builder"
        multiline
        placeholder="Data, states, rules. For example: shows today's habits from the database; empty state when there are none."
        value={frame.notes}
        onCommit={(v) => updateFrame(frame.id, { notes: v.slice(0, MAX_NOTES) })}
      />
      <p className="dzp-note">{specs ? `${specs} annotated ${specs === 1 ? "element" : "elements"} in this frame.` : "Select elements in the frame to annotate them."}</p>
    </Section>
  );
}

function SpecSection({ items }: { items: Item[] }) {
  const { data } = useProjectDesign();
  const components = data?.components.map((c) => c.name) ?? [];
  const spec = (k: keyof DesignSpec) => common(items, (i: Item) => i.node.spec?.[k] ?? "");
  const comp = common(items, (i: Item) => i.node.component ?? "");
  const put = (k: keyof DesignSpec, v: string) =>
    updateNodes(
      items.map((i) => i.id),
      (n) => {
        const next: DesignSpec = { ...(n.spec ?? {}) };
        if (v.trim()) next[k] = v.trim().slice(0, 2000);
        else delete next[k];
        n.spec = Object.keys(next).length ? next : null;
      },
    );
  const putComp = (v: string) =>
    updateNodes(
      items.map((i) => i.id),
      (n) => {
        n.component = v.trim() ? v.trim().slice(0, 120) : null;
      },
    );
  const compOptions: Opt<string>[] = [{ value: "", label: "None" }, ...[...new Set([...components, ...(comp && comp !== MIXED && !components.includes(comp) ? [comp] : [])])].map((c) => ({ value: c, label: c }))];
  return (
    <>
      <Section title="What it is">
        <Row label="Role">
          <TextInput title="Role" className="dzp-grow" placeholder="button, list, form…" value={spec("role")} onCommit={(v) => put("role", v)} />
        </Row>
        <div className={cx("dzp-chips")}>
          {ROLES.slice(0, 8).map((r) => (
            <button key={r} type="button" className={cx("dzp-chip", spec("role") === r && "is-on")} onClick={() => put("role", spec("role") === r ? "" : r)}>
              {r}
            </button>
          ))}
        </div>
        <Row label="Component">
          {components.length ? (
            <SelectField title="Project component" className="dzp-grow" value={comp as Maybe<string>} options={compOptions} onChange={putComp} />
          ) : (
            <TextInput title="Project component" className="dzp-grow" placeholder="Button" value={comp} onCommit={putComp} />
          )}
        </Row>
      </Section>
      <Section title="What it does">
        <TextInput title="Action" multiline placeholder="Creates the habit (POST /api/habits) and goes back." value={spec("action")} onCommit={(v) => put("action", v)} />
      </Section>
      <Section title="What it shows">
        <TextInput title="Data" multiline placeholder="habits[] from the database: name, colour, streak." value={spec("data")} onCommit={(v) => put("data", v)} />
      </Section>
      <Section title="Notes">
        <TextInput title="Notes" multiline placeholder="States, validation, empty and error cases." value={spec("notes")} onCommit={(v) => put("notes", v)} />
      </Section>
    </>
  );
}
