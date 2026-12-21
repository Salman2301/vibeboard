// The inspector's Design tab (docs/plans/design-canvas.md, "Inspector"): align and distribute, the frame's settings,
// position and size (lock ratio, sizing in auto layout), auto layout, appearance (opacity, blend, radius, clip), fill,
// stroke, effects, typography, icon, image, input, the HTML tag and export. Multi-selections show "Mixed" and write
// to every item. Every control edits through ops.ts (inspect-model.ts).
import { useState } from "react";
import {
  DESIGN_DEVICES,
  DESIGN_TAGS_BY_TYPE,
  SCREEN_ID_PATTERN,
  isAutoLayout,
  px,
  type DesignFrame,
  type DesignFrameKind,
  type DesignNode,
  type DesignPlatform,
  type DesignStyle,
  type DesignTag,
} from "../../../../src/shared/design";
import { api } from "../../api";
import { useProject } from "../../state";
import { Popover, Segmented, Switch, cx, toast } from "../../ui";
import { copyAsHtml } from "../clipboard";
import { addAutoLayout, align, distribute, removeAutoLayout, setStyle, updateFrame, updateNodes } from "../ops";
import { framesInOrder, getDesign, useDesign } from "../store";
import { openOverlay } from "../uiStore";
import { ColorField, useProjectColors, Swatch } from "./color";
import { blurOf, gradientToCss, parseGradient, parseShadows, round2, shadowsToCss, urlOf, withBlur, type Shadow } from "./css";
import { Glyph, IconChoice, IconToggle, MIXED, NumField, Row, Section, SelectField, TextInput, common, type Maybe, type Opt } from "./fields";
import { IconGrid } from "./IconGrid";
import {
  alignmentOf,
  alignmentPatch,
  fillOf,
  fillPatch,
  geomOf,
  inFlow,
  paddingOf,
  paddingPatch,
  radiusOf,
  radiusPatch,
  setGeom,
  sizingOf,
  sizingPatch,
  strokeOf,
  strokePatch,
  tx,
  type Axis3,
  type Item,
  type Sizing,
} from "./inspect-model";

const ids = (items: Item[]) => items.map((i) => i.id);
const styleVal = (items: Item[], k: keyof DesignStyle): Maybe<string | undefined> => common(items, (i: Item) => i.node.style[k]);

/** Live edits (picker drags) join the running transaction; others are their own step. setStyle handles both. */
const styleSetter = (items: Item[]) => (patch: DesignStyle) => setStyle(ids(items), patch);

export function DesignTab({ items }: { items: Item[] }) {
  const single = items.length === 1 ? items[0]! : null;
  const allBoxes = items.every((i) => i.node.type === "box");
  const allType = common(items, (i: Item) => i.node.type);
  const textish = items.every((i) => i.node.type === "text" || i.node.type === "input" || (i.node.type === "box" && !!i.node.text));
  const nodesOnly = items.every((i) => !i.frame);
  return (
    <>
      {!(single?.frame) && <AlignRow items={items} />}
      {single?.frame && <FrameSection frame={single.frame} />}
      <LayoutSection items={items} />
      {allBoxes && <AutoLayoutSection items={items} />}
      <AppearanceSection items={items} />
      {textish && <TypographySection items={items} />}
      {allType === "icon" && <IconSection items={items} />}
      {allType === "image" && single && <ImageSection item={single} />}
      {allType === "input" && <InputSection items={items} />}
      <FillSection items={items} />
      <StrokeSection items={items} />
      <EffectsSection items={items} />
      {!textish && allBoxes && <TypographySection items={items} optional />}
      {nodesOnly && allType !== MIXED && <TagSection items={items} type={allType as DesignNode["type"]} />}
      <ExportSection items={items} />
    </>
  );
}

// ---------------------------------------------------------------- align

function AlignRow({ items }: { items: Item[] }) {
  const list = ids(items);
  const btn = (edge: Parameters<typeof align>[1], title: string) => (
    <IconToggle key={edge} title={title} onClick={() => align(list, edge)}>
      <Glyph name={`align-${edge}`} />
    </IconToggle>
  );
  return (
    <div className="dzp-align">
      {btn("left", "Align left")}
      {btn("hcenter", "Align centres horizontally")}
      {btn("right", "Align right")}
      {btn("top", "Align top")}
      {btn("vcenter", "Align centres vertically")}
      {btn("bottom", "Align bottom")}
      <span className="dzp-align__sep" />
      <IconToggle title="Distribute horizontally" disabled={items.length < 3} onClick={() => distribute(list, "x")}>
        <Glyph name="dist-x" />
      </IconToggle>
      <IconToggle title="Distribute vertically" disabled={items.length < 3} onClick={() => distribute(list, "y")}>
        <Glyph name="dist-y" />
      </IconToggle>
    </div>
  );
}

// ---------------------------------------------------------------- frame

const PLATFORM_LABEL: Record<DesignPlatform, string> = { ios: "iOS", android: "Android", web: "Web" };
const DEVICE_OPTIONS: Opt<string>[] = [
  ...DESIGN_DEVICES.map((d) => ({ value: d.id, label: `${d.label}  ${d.width}×${d.height}`, group: PLATFORM_LABEL[d.platform] })),
  { value: "custom", label: "Custom size", group: "Other" },
];
const KIND_OPTIONS: Opt<DesignFrameKind>[] = [
  { value: "screen", label: "Screen (built)" },
  { value: "component", label: "Component" },
  { value: "note", label: "Note (not built)" },
];

/** Why a screen id is refused, or null. */
export function screenIdError(frame: DesignFrame, value: string): string | null {
  const v = value.trim();
  if (!v) return "A screen needs an id.";
  if (!SCREEN_ID_PATTERN.test(v)) return "Use lower-case letters, digits and dashes.";
  if (framesInOrder(getDesign()).some((f) => f.id !== frame.id && f.screenId === v)) return "Another frame uses this id.";
  return null;
}

function FrameSection({ frame }: { frame: DesignFrame }) {
  const slug = useDesign((s) => s.slug);
  const { data: project } = useProject(slug);
  const apps = (project?.apps ?? []).filter((a) => a.platform === frame.platform);
  const [idError, setIdError] = useState<string | null>(null);
  const landscape = frame.width > frame.height;
  const clip = frame.root.style.overflow === "hidden";
  return (
    <Section title="Frame">
      <Row>
        <SelectField
          title="Device"
          className="dzp-grow"
          value={frame.device ?? "custom"}
          options={DEVICE_OPTIONS}
          onChange={(v) => {
            if (v === "custom") updateFrame(frame.id, { device: null });
            else updateFrame(frame.id, { device: v });
          }}
        />
        <IconToggle title={landscape ? "Portrait" : "Landscape"} onClick={() => updateFrame(frame.id, { width: frame.height, height: frame.width })}>
          <Glyph name="rotate" />
        </IconToggle>
      </Row>
      <Row>
        <Segmented
          size="sm"
          label="Platform"
          className="dzp-grow"
          value={frame.platform}
          items={(["ios", "android", "web"] as DesignPlatform[]).map((p) => ({ id: p, label: PLATFORM_LABEL[p] }))}
          onChange={(p) => updateFrame(frame.id, { platform: p, ...(frame.appId && !(project?.apps ?? []).some((a) => a.id === frame.appId && a.platform === p) ? { appId: null } : {}) })}
        />
      </Row>
      <Row label="Kind">
        <SelectField title="Kind" className="dzp-grow" value={frame.kind} options={KIND_OPTIONS} onChange={(k) => updateFrame(frame.id, { kind: k })} />
      </Row>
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
      <Row label="App">
        <SelectField
          title="App"
          className="dzp-grow"
          value={frame.appId ?? "__auto"}
          options={[{ value: "__auto", label: apps.length ? "Automatic" : `No ${PLATFORM_LABEL[frame.platform]} app yet` }, ...apps.map((a) => ({ value: a.id, label: a.title }))]}
          onChange={(v) => updateFrame(frame.id, { appId: v === "__auto" ? null : v })}
        />
      </Row>
      <Row label="Route">
        <TextInput title="Route" className="dzp-grow" mono placeholder={frame.platform === "web" ? "/settings" : "Optional"} value={frame.route ?? ""} onCommit={(v) => updateFrame(frame.id, { route: v.trim() || null })} />
      </Row>
      <div className="dzp-switches">
        <Switch size="sm" checked={frame.start} label="First screen" onChange={(v) => updateFrame(frame.id, { start: v })} />
        <Switch size="sm" checked={clip} label="Clip content" onChange={(v) => setStyle([frame.id], { overflow: v ? "hidden" : "" })} />
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------- position and size

const SIZING_OPTIONS: Opt<Sizing>[] = [
  { value: "fixed", label: "Fixed" },
  { value: "hug", label: "Hug" },
  { value: "fill", label: "Fill" },
];

function LayoutSection({ items }: { items: Item[] }) {
  useDesign((s) => s.layoutTick);
  const [lock, setLock] = useState(false);
  const geoms = items.map(geomOf);
  const val = (k: "x" | "y" | "w" | "h") => common(geoms, (g: ReturnType<typeof geomOf>) => round2(g[k]));
  const movable = geoms.every((g) => g.movable);
  const sizable = items.some((i) => inFlow(i) || (i.node.type === "box" && isAutoLayout(i.node) && !i.frame));
  const sizing = (dim: "width" | "height") => common(items, (i: Item) => sizingOf(i, dim));
  const setSizing = (dim: "width" | "height", mode: Sizing) => tx(() => items.forEach((i) => !i.frame && setStyle([i.id], sizingPatch(i, dim, mode))));
  const sizingOpts = (dim: "width" | "height") => (items.every(inFlow) ? SIZING_OPTIONS : SIZING_OPTIONS.filter((o) => o.value !== "fill" || dim === "width"));
  return (
    <Section title="Layout">
      <div className="dzp-grid2">
        <NumField label="X" title="X" value={val("x")} disabled={!movable} onChange={(v) => setGeom(items, { x: v })} />
        <NumField label="Y" title="Y" value={val("y")} disabled={!movable} onChange={(v) => setGeom(items, { y: v })} />
      </div>
      <div className="dzp-grid2 dzp-grid2--lock">
        <NumField label="W" title="Width" min={0} value={val("w")} onChange={(v) => setGeom(items, { w: v }, lock)} />
        <NumField label="H" title="Height" min={0} value={val("h")} onChange={(v) => setGeom(items, { h: v }, lock)} />
        <IconToggle className="dzp-lock" on={lock} title={lock ? "Unlock the ratio" : "Lock the ratio"} onClick={() => setLock(!lock)}>
          <Glyph name={lock ? "ratio" : "ratio-off"} />
        </IconToggle>
      </div>
      {sizable && (
        <div className="dzp-grid2">
          <SelectField title="Width sizing" value={sizing("width") as Maybe<Sizing>} options={sizingOpts("width")} onChange={(m) => setSizing("width", m)} />
          <SelectField title="Height sizing" value={sizing("height") as Maybe<Sizing>} options={sizingOpts("height")} onChange={(m) => setSizing("height", m)} />
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- auto layout

function AutoLayoutSection({ items }: { items: Item[] }) {
  const on = items.every((i) => isAutoLayout(i.node));
  const some = items.some((i) => isAutoLayout(i.node));
  const list = ids(items);
  const [perSide, setPerSide] = useState(false);
  if (!on)
    return (
      <Section
        title="Auto layout"
        actions={
          <IconToggle title="Add auto layout (⇧A)" onClick={() => addAutoLayout(list)}>
            <Glyph name="plus" />
          </IconToggle>
        }
      >
        {some ? <p className="dzp-note">Some of the selection has auto layout.</p> : null}
      </Section>
    );
  const first = items[0]!.node;
  const set = styleSetter(items);
  const dir = common(items, (i: Item) => ((i.node.style.flexDirection ?? "row").startsWith("column") ? "column" : "row"));
  const wrap = items.every((i) => i.node.style.flexWrap === "wrap");
  const al = alignmentOf(first);
  const between = items.every((i) => alignmentOf(i.node).between);
  const gap = common(items, (i: Item) => px(i.node.style.gap ?? i.node.style.columnGap ?? "0") ?? 0);
  const pads = items.map((i) => paddingOf(i.node));
  const pad = (k: number) => common(pads, (p: [number, number, number, number]) => p[k]!);
  const setPad = (fn: (p: [number, number, number, number]) => [number, number, number, number]) =>
    tx(() => items.forEach((i) => setStyle([i.id], paddingPatch(fn(paddingOf(i.node))))));
  const padX = common(pads, (p: [number, number, number, number]) => (p[1] === p[3] ? p[1] : NaN));
  const padY = common(pads, (p: [number, number, number, number]) => (p[0] === p[2] ? p[0] : NaN));
  const cells: [Axis3, Axis3][] = [];
  for (const y of ["start", "center", "end"] as Axis3[]) for (const x of ["start", "center", "end"] as Axis3[]) cells.push([x, y]);
  return (
    <Section
      title="Auto layout"
      actions={
        <IconToggle title="Remove auto layout" onClick={() => removeAutoLayout(list)}>
          <Glyph name="minus" />
        </IconToggle>
      }
    >
      <div className="dzp-al">
        <div className="dzp-al__left">
          <div className="dzp-row">
            <IconChoice
              title="Direction"
              value={dir as Maybe<"row" | "column">}
              onChange={(d) => set({ flexDirection: d === "row" ? "" : "column" })}
              items={[
                { value: "row", glyph: <Glyph name="dir-row" />, title: "Horizontal" },
                { value: "column", glyph: <Glyph name="dir-col" />, title: "Vertical" },
              ]}
            />
            <IconToggle on={wrap} title={wrap ? "Don't wrap" : "Wrap"} onClick={() => set({ flexWrap: wrap ? "" : "wrap" })}>
              <Glyph name="wrap" />
            </IconToggle>
          </div>
          <NumField
            label={<Glyph name={dir === "column" ? "gap-v" : "gap"} />}
            title="Gap between items"
            min={0}
            value={between ? null : gap}
            emptyText="Auto"
            onRaw={(t) => t.toLowerCase() === "auto" && set({ justifyContent: "space-between" })}
            onChange={(v) => tx(() => items.forEach((i) => setStyle([i.id], { gap: `${v}px`, rowGap: "", columnGap: "", ...(alignmentOf(i.node).between ? { justifyContent: "flex-start" } : {}) })))}
          />
        </div>
        <div className="dzp-al__grid" role="group" aria-label="Alignment">
          {cells.map(([x, y]) => {
            const row = dir !== "column";
            const active = (between && row ? true : al.x === x) && (between && !row ? true : al.y === y);
            return (
              <button
                key={`${x}-${y}`}
                type="button"
                className={cx("dzp-al__cell", active && "is-on")}
                title={`Align ${y === "center" ? "middle" : y} ${x === "center" ? "centre" : x === "start" ? "left" : "right"}`}
                onClick={() => tx(() => items.forEach((i) => setStyle([i.id], alignmentPatch(i.node, x, y))))}
              >
                <span />
              </button>
            );
          })}
        </div>
      </div>
      <div className="dzp-row">
        <IconToggle on={between} title={between ? "Packed" : "Space between"} onClick={() => tx(() => items.forEach((i) => setStyle([i.id], { justifyContent: between ? "flex-start" : "space-between" })))}>
          <Glyph name="space-between" />
        </IconToggle>
        <span className="dzp-row__hint">{between ? "Space between" : "Packed"}</span>
      </div>
      {perSide ? (
        <div className="dzp-grid4">
          {(["t", "r", "b", "l"] as const).map((s, k) => (
            <NumField key={s} label={<Glyph name={`pad-${s}`} />} title={`Padding ${["top", "right", "bottom", "left"][k]}`} min={0} value={pad(k)} onChange={(v) => setPad((p) => p.map((x, j) => (j === k ? v : x)) as [number, number, number, number])} />
          ))}
          <IconToggle on title="Padding for both sides" onClick={() => setPerSide(false)}>
            <Glyph name="sides" />
          </IconToggle>
        </div>
      ) : (
        <div className="dzp-grid2 dzp-grid2--lock">
          <NumField label={<Glyph name="pad-x" />} title="Horizontal padding" min={0} value={Number.isNaN(padX) ? MIXED : padX} onChange={(v) => setPad((p) => [p[0], v, p[2], v])} />
          <NumField label={<Glyph name="pad-y" />} title="Vertical padding" min={0} value={Number.isNaN(padY) ? MIXED : padY} onChange={(v) => setPad((p) => [v, p[1], v, p[3]])} />
          <IconToggle title="Padding per side" onClick={() => setPerSide(true)}>
            <Glyph name="sides" />
          </IconToggle>
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- appearance

const BLENDS: Opt<string>[] = ["normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"].map((b) => ({
  value: b,
  label: b === "normal" ? "Normal" : b.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()),
}));

function AppearanceSection({ items }: { items: Item[] }) {
  const [corners, setCorners] = useState(false);
  const set = styleSetter(items);
  const opacity = common(items, (i: Item) => {
    const o = i.node.style.opacity;
    return o === undefined || o === "" ? 100 : Math.round(Number(o) * 100);
  });
  const blend = styleVal(items, "mixBlendMode");
  const radii = items.map((i) => radiusOf(i.node));
  const r = (k: number) => common(radii, (x: [number, number, number, number]) => x[k]!);
  const rAll = common(radii, (x: [number, number, number, number]) => (x.every((v) => v === x[0]) ? x[0] : NaN));
  const setR = (fn: (x: [number, number, number, number]) => [number, number, number, number]) => tx(() => items.forEach((i) => setStyle([i.id], radiusPatch(fn(radiusOf(i.node))))));
  const boxes = items.every((i) => i.node.type === "box" || i.node.type === "image");
  const clip = common(items, (i: Item) => i.node.style.overflow === "hidden");
  return (
    <Section title="Appearance">
      <div className="dzp-grid2">
        <NumField label={<Glyph name="opacity" />} title="Opacity" min={0} max={100} suffix="%" value={opacity} onChange={(v) => set({ opacity: v >= 100 ? "" : String(round2(v / 100)) })} />
        <SelectField title="Blend mode" value={(blend === undefined ? "normal" : blend) as Maybe<string>} options={BLENDS} onChange={(v) => set({ mixBlendMode: v === "normal" ? "" : v })} />
      </div>
      {corners ? (
        <div className="dzp-grid4">
          {(["tl", "tr", "br", "bl"] as const).map((c, k) => (
            <NumField key={c} label={<Glyph name={`c-${c}`} />} title={`Corner radius ${["top left", "top right", "bottom right", "bottom left"][k]}`} min={0} value={r(k)} onChange={(v) => setR((x) => x.map((y, j) => (j === k ? v : y)) as [number, number, number, number])} />
          ))}
          <IconToggle on title="One radius" onClick={() => setCorners(false)}>
            <Glyph name="corners" />
          </IconToggle>
        </div>
      ) : (
        <div className="dzp-grid2 dzp-grid2--lock">
          <NumField label={<Glyph name="radius" />} title="Corner radius" min={0} value={Number.isNaN(rAll) ? MIXED : rAll} onChange={(v) => setR(() => [v, v, v, v])} />
          {boxes ? (
            <label className="dzp-check" title="Hide what overflows the box">
              <input type="checkbox" checked={clip === true} ref={(el) => { if (el) el.indeterminate = clip === MIXED; }} onChange={(e) => set({ overflow: e.target.checked ? "hidden" : "" })} />
              <span>Clip</span>
            </label>
          ) : (
            <span />
          )}
          <IconToggle title="Radius per corner" onClick={() => setCorners(true)}>
            <Glyph name="corners" />
          </IconToggle>
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- fill

function FillSection({ items }: { items: Item[] }) {
  const tokens = useProjectColors();
  const fills = items.map((i) => fillOf(i.node));
  const key = common(fills, (f: ReturnType<typeof fillOf>) => (f ? `${f.kind}:${f.value}` : ""));
  const first = fills[0] ?? null;
  const set = (f: ReturnType<typeof fillOf>) => tx(() => items.forEach((i) => setStyle([i.id], fillPatch(f, i.node))));
  const addFill = () => set({ kind: "solid", value: items[0]?.node.type === "text" ? "#eef2ff" : "#d9d9d9" });
  if (key === "" || !first)
    return (
      <Section
        title="Fill"
        actions={
          <IconToggle title="Add a fill" onClick={addFill}>
            <Glyph name="plus" />
          </IconToggle>
        }
      />
    );
  if (key === MIXED && fills.some((f) => !f || f.kind !== first.kind))
    return (
      <Section
        title="Fill"
        actions={
          <IconToggle title="Replace the mixed fills" onClick={addFill}>
            <Glyph name="plus" />
          </IconToggle>
        }
      >
        <p className="dzp-note">Mixed fills. Click + to replace them.</p>
      </Section>
    );
  const kind = first.kind;
  return (
    <Section
      title="Fill"
      actions={
        <IconToggle title="Remove the fill" onClick={() => set(null)}>
          <Glyph name="minus" />
        </IconToggle>
      }
    >
      <Row>
        <SelectField
          title="Fill type"
          className="dzp-w-kind"
          value={kind}
          options={[
            { value: "solid", label: "Solid" },
            { value: "gradient", label: "Gradient" },
            { value: "image", label: "Image" },
          ]}
          onChange={(k) => {
            if (k === kind) return;
            const base = kind === "solid" ? first.value : parseGradient(first.value)?.stops[0]?.color ?? "#d9d9d9";
            if (k === "solid") set({ kind: "solid", value: base });
            else if (k === "gradient") set({ kind: "gradient", value: gradientToCss({ angle: 180, stops: [{ color: base, at: 0 }, { color: "#ffffff", at: 100 }] }) });
            else void pickBackgroundImage(items);
          }}
        />
        {kind === "solid" && <ColorField className="dzp-grow" title="Fill colour" value={key === MIXED ? MIXED : first.value} onChange={(css) => set({ kind: "solid", value: css })} />}
      </Row>
      {kind === "solid" && tokens.length > 0 && (
        <div className="dzp-tokens" aria-label="Project colours">
          {tokens.slice(0, 14).map((t) => (
            <button key={t.name} type="button" className="dzp-tokens__item" title={`${t.name} · ${t.value}`} aria-label={t.name} onClick={() => set({ kind: "solid", value: t.css })}>
              <Swatch color={t.value} size={16} />
            </button>
          ))}
        </div>
      )}
      {kind === "gradient" && <GradientEditor value={first.value} onChange={(v) => set({ kind: "gradient", value: v })} />}
      {kind === "image" && (
        <>
          <Row>
            <TextInput title="Image URL" className="dzp-grow" mono value={urlOf(first.value) ?? ""} placeholder="https://…" onCommit={(v) => v.trim() && set({ kind: "image", value: `url("${v.trim()}")` })} />
            <IconToggle title="Upload an image" onClick={() => void pickBackgroundImage(items)}>
              <Glyph name="plus" />
            </IconToggle>
          </Row>
          <Row label="Fit">
            <SelectField
              title="Image fit"
              className="dzp-grow"
              value={(styleVal(items, "backgroundSize") ?? "cover") as Maybe<string>}
              options={[
                { value: "cover", label: "Fill" },
                { value: "contain", label: "Fit" },
                { value: "auto", label: "Original size" },
                { value: "100% 100%", label: "Stretch" },
              ]}
              onChange={(v) => setStyle(ids(items), { backgroundSize: v })}
            />
          </Row>
        </>
      )}
    </Section>
  );
}

async function pickBackgroundImage(items: Item[]): Promise<void> {
  const file = await pickFile();
  const slug = getDesign().slug;
  if (!file || !slug) return;
  try {
    const att = await api.uploadAttachment(slug, file);
    tx(() => items.forEach((i) => setStyle([i.id], fillPatch({ kind: "image", value: `url("${att.url}")` }, i.node))));
  } catch (e) {
    toast({ title: "Couldn't upload the image", body: (e as Error).message, tone: "error" });
  }
}

function pickFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.oncancel = () => resolve(null);
    input.click();
  });
}

function GradientEditor({ value, onChange }: { value: string; onChange: (css: string) => void }) {
  const g = parseGradient(value);
  if (!g) return <TextInput title="Gradient" mono value={value} onCommit={(v) => v.trim() && onChange(v.trim())} />;
  const put = (next: typeof g) => onChange(gradientToCss(next));
  return (
    <div className="dzp-gradient">
      <div className="dzp-gradient__bar" style={{ background: gradientToCss({ ...g, angle: 90 }) }} />
      <Row>
        <NumField label={<Glyph name="rotate" />} title="Angle" suffix="°" value={g.angle} onChange={(v) => put({ ...g, angle: ((v % 360) + 360) % 360 })} />
        <IconToggle
          title="Add a colour stop"
          onClick={() => {
            const last = g.stops[g.stops.length - 1]!;
            const prev = g.stops[g.stops.length - 2] ?? last;
            put({ ...g, stops: [...g.stops.slice(0, -1), { color: prev.color, at: Math.round((prev.at + last.at) / 2) }, last].sort((a, b) => a.at - b.at) });
          }}
        >
          <Glyph name="plus" />
        </IconToggle>
      </Row>
      {g.stops.map((s, k) => (
        <div key={k} className="dzp-row">
          <NumField className="dzp-w-pos" title="Stop position" suffix="%" min={0} max={100} value={s.at} onChange={(v) => put({ ...g, stops: g.stops.map((x, j) => (j === k ? { ...x, at: v } : x)) })} />
          <ColorField className="dzp-grow" title="Stop colour" value={s.color} onChange={(css) => put({ ...g, stops: g.stops.map((x, j) => (j === k ? { ...x, color: css } : x)) })} />
          <IconToggle title="Remove the stop" disabled={g.stops.length <= 2} onClick={() => put({ ...g, stops: g.stops.filter((_, j) => j !== k) })}>
            <Glyph name="minus" />
          </IconToggle>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- stroke

function StrokeSection({ items }: { items: Item[] }) {
  const strokes = items.map((i) => strokeOf(i.node));
  const first = strokes[0] ?? null;
  const set = (fn: (s: NonNullable<ReturnType<typeof strokeOf>> | null) => ReturnType<typeof strokeOf>) => tx(() => items.forEach((i) => setStyle([i.id], strokePatch(fn(strokeOf(i.node))))));
  if (!strokes.some(Boolean) || !first)
    return (
      <Section
        title="Stroke"
        actions={
          <IconToggle title="Add a stroke" onClick={() => set(() => ({ width: 1, style: "solid", color: "#e2e8f0", sides: "all" }))}>
            <Glyph name="plus" />
          </IconToggle>
        }
      />
    );
  const v = <K extends "width" | "style" | "color" | "sides">(k: K) => common(strokes, (s: ReturnType<typeof strokeOf>) => (s ? s[k] : undefined));
  return (
    <Section
      title="Stroke"
      actions={
        <IconToggle title="Remove the stroke" onClick={() => set(() => null)}>
          <Glyph name="minus" />
        </IconToggle>
      }
    >
      <ColorField title="Stroke colour" value={v("color") as Maybe<string>} onChange={(css) => set((s) => ({ ...(s ?? first), color: css }))} />
      <div className="dzp-grid3">
        <NumField label={<Glyph name="sides" />} title="Stroke width" min={0} value={v("width") as Maybe<number>} onChange={(w) => set((s) => ({ ...(s ?? first), width: w }))} />
        <SelectField
          title="Stroke style"
          value={v("style") as Maybe<string>}
          options={[
            { value: "solid", label: "Solid" },
            { value: "dashed", label: "Dashed" },
            { value: "dotted", label: "Dotted" },
          ]}
          onChange={(st) => set((s) => ({ ...(s ?? first), style: st }))}
        />
        <SelectField
          title="Sides"
          value={v("sides") as Maybe<string>}
          options={[
            { value: "all", label: "All" },
            { value: "top", label: "Top" },
            { value: "bottom", label: "Bottom" },
            { value: "left", label: "Left" },
            { value: "right", label: "Right" },
          ]}
          onChange={(sd) => set((s) => ({ ...(s ?? first), sides: sd as "all" }))}
        />
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------- effects

type EffectKind = "drop" | "inner" | "blur" | "bg-blur";
interface Effect {
  kind: EffectKind;
  shadow?: Shadow;
  radius?: number;
}

function effectsOf(n: DesignNode): Effect[] {
  const out: Effect[] = parseShadows(n.style.boxShadow).map((s) => ({ kind: s.inset ? "inner" : "drop", shadow: s }));
  const lb = blurOf(n.style.filter);
  if (lb !== null) out.push({ kind: "blur", radius: lb });
  const bb = blurOf(n.style.backdropFilter);
  if (bb !== null) out.push({ kind: "bg-blur", radius: bb });
  return out;
}

function effectsPatch(n: DesignNode, list: Effect[]): DesignStyle {
  const shadows = list.filter((e) => e.shadow).map((e) => ({ ...e.shadow!, inset: e.kind === "inner" }));
  const lb = list.find((e) => e.kind === "blur");
  const bb = list.find((e) => e.kind === "bg-blur");
  return {
    boxShadow: shadows.length ? shadowsToCss(shadows) : "",
    filter: withBlur(n.style.filter, lb ? (lb.radius ?? 4) : null),
    backdropFilter: withBlur(n.style.backdropFilter, bb ? (bb.radius ?? 12) : null),
  };
}

const EFFECT_OPTIONS: Opt<EffectKind>[] = [
  { value: "drop", label: "Drop shadow" },
  { value: "inner", label: "Inner shadow" },
  { value: "blur", label: "Layer blur" },
  { value: "bg-blur", label: "Background blur" },
];

function EffectsSection({ items }: { items: Item[] }) {
  const lists = items.map((i) => effectsOf(i.node));
  const same = common(lists, (l: Effect[]) => JSON.stringify(l));
  const list = lists[0] ?? [];
  const put = (next: Effect[]) => tx(() => items.forEach((i) => setStyle([i.id], effectsPatch(i.node, next))));
  const add = () => put([...(same === MIXED ? [] : list), { kind: "drop", shadow: { inset: false, x: 0, y: 4, blur: 12, spread: 0, color: "rgba(0, 0, 0, 0.12)" } }]);
  return (
    <Section
      title="Effects"
      actions={
        <IconToggle title="Add an effect" onClick={add}>
          <Glyph name="plus" />
        </IconToggle>
      }
    >
      {same === MIXED ? (
        <p className="dzp-note">Mixed effects. Click + to replace them.</p>
      ) : list.length ? (
        list.map((e, k) => {
          const change = (patch: Partial<Effect>) => put(list.map((x, j) => (j === k ? { ...x, ...patch } : x)));
          const sh = (patch: Partial<Shadow>) => change({ shadow: { ...e.shadow!, ...patch } });
          return (
            <div key={k} className="dzp-effect">
              <div className="dzp-row">
                <SelectField
                  title="Effect"
                  className="dzp-grow"
                  value={e.kind}
                  options={EFFECT_OPTIONS}
                  onChange={(kind) => {
                    if (kind === "drop" || kind === "inner") change({ kind, shadow: e.shadow ?? { inset: kind === "inner", x: 0, y: 4, blur: 12, spread: 0, color: "rgba(0, 0, 0, 0.12)" }, radius: undefined });
                    else change({ kind, shadow: undefined, radius: e.radius ?? (kind === "blur" ? 4 : 12) });
                  }}
                />
                <IconToggle title="Remove the effect" onClick={() => put(list.filter((_, j) => j !== k))}>
                  <Glyph name="minus" />
                </IconToggle>
              </div>
              {e.shadow ? (
                <>
                  <div className="dzp-grid4 dzp-grid4--plain">
                    <NumField label="X" title="Shadow x" value={e.shadow.x} onChange={(v) => sh({ x: v })} />
                    <NumField label="Y" title="Shadow y" value={e.shadow.y} onChange={(v) => sh({ y: v })} />
                    <NumField label="B" title="Shadow blur" min={0} value={e.shadow.blur} onChange={(v) => sh({ blur: v })} />
                    <NumField label="S" title="Shadow spread" value={e.shadow.spread} onChange={(v) => sh({ spread: v })} />
                  </div>
                  <ColorField title="Shadow colour" value={e.shadow.color} onChange={(css) => sh({ color: css })} />
                </>
              ) : (
                <NumField label={<Glyph name="opacity" />} title="Blur radius" min={0} value={e.radius ?? 0} onChange={(v) => change({ radius: v })} />
              )}
            </div>
          );
        })
      ) : null}
    </Section>
  );
}

// ---------------------------------------------------------------- typography

export const FONTS: { family: string; kind: "sans" | "serif" | "mono" }[] = [
  { family: "Inter", kind: "sans" }, { family: "Roboto", kind: "sans" }, { family: "Geist", kind: "sans" }, { family: "DM Sans", kind: "sans" },
  { family: "Manrope", kind: "sans" }, { family: "Plus Jakarta Sans", kind: "sans" }, { family: "Figtree", kind: "sans" }, { family: "Outfit", kind: "sans" },
  { family: "Poppins", kind: "sans" }, { family: "Montserrat", kind: "sans" }, { family: "Open Sans", kind: "sans" }, { family: "Lato", kind: "sans" },
  { family: "Nunito", kind: "sans" }, { family: "Work Sans", kind: "sans" }, { family: "Rubik", kind: "sans" }, { family: "Space Grotesk", kind: "sans" },
  { family: "IBM Plex Sans", kind: "sans" }, { family: "Sora", kind: "sans" }, { family: "Karla", kind: "sans" }, { family: "Mulish", kind: "sans" },
  { family: "Raleway", kind: "sans" }, { family: "Fira Sans", kind: "sans" }, { family: "Source Sans 3", kind: "sans" }, { family: "Noto Sans", kind: "sans" },
  { family: "Bricolage Grotesque", kind: "sans" }, { family: "Playfair Display", kind: "serif" }, { family: "Merriweather", kind: "serif" },
  { family: "Lora", kind: "serif" }, { family: "Instrument Serif", kind: "serif" }, { family: "Libre Baskerville", kind: "serif" },
  { family: "JetBrains Mono", kind: "mono" }, { family: "IBM Plex Mono", kind: "mono" }, { family: "Geist Mono", kind: "mono" }, { family: "Space Mono", kind: "mono" },
];
const SYSTEM_FONT = "-apple-system, system-ui, sans-serif";

/** The family name a font-family value starts with ("Inter" from "Inter, system-ui, sans-serif"). */
const familyName = (v: string | undefined): string => (v ?? "").split(",")[0]!.trim().replace(/^["']|["']$/g, "");

function fontCss(name: string): string {
  if (name === "__system") return SYSTEM_FONT;
  const f = FONTS.find((x) => x.family === name);
  const q = /\s/.test(name) ? `"${name}"` : name;
  return `${q}, ${f?.kind === "serif" ? "serif" : f?.kind === "mono" ? "monospace" : "system-ui, sans-serif"}`;
}

const WEIGHTS: Opt<string>[] = [
  ["100", "Thin"], ["200", "Extra light"], ["300", "Light"], ["400", "Regular"], ["500", "Medium"], ["600", "Semibold"], ["700", "Bold"], ["800", "Extra bold"], ["900", "Black"],
].map(([value, label]) => ({ value: value!, label: label! }));

function TypographySection({ items, optional }: { items: Item[]; optional?: boolean }) {
  const set = styleSetter(items);
  const has = items.some((i) => i.node.style.fontFamily || i.node.style.fontSize || i.node.style.color || i.node.style.fontWeight);
  const [open, setOpen] = useState(false);
  if (optional && !has && !open)
    return (
      <Section
        title="Text style"
        actions={
          <IconToggle title="Set the text style of everything inside" onClick={() => setOpen(true)}>
            <Glyph name="plus" />
          </IconToggle>
        }
      />
    );
  const fam = common(items, (i: Item) => familyName(i.node.style.fontFamily));
  const famValue = fam === MIXED ? MIXED : !fam ? "" : /^(-apple-system|system-ui|BlinkMacSystemFont)$/.test(fam) ? "__system" : fam;
  const famOptions: Opt<string>[] = [
    { value: "", label: "Inherited", group: "In use" },
    ...(fam !== MIXED && fam && famValue !== "__system" && !FONTS.some((f) => f.family === fam) ? [{ value: fam, label: fam, group: "In use" }] : []),
    { value: "__system", label: "System (SF, Segoe UI)", group: "System" },
    ...FONTS.map((f) => ({ value: f.family, label: f.family, group: f.kind === "serif" ? "Serif" : f.kind === "mono" ? "Monospace" : "Sans serif" })),
  ];
  const weight = common(items, (i: Item) => {
    const w = i.node.style.fontWeight;
    return w === "bold" ? "700" : w === "normal" || !w ? "400" : w;
  });
  const size = common(items, (i: Item) => px(i.node.style.fontSize));
  const lh = common(items, (i: Item) => i.node.style.lineHeight ?? "");
  const lhNum = lh === MIXED ? MIXED : lh === "" ? null : px(lh) ?? (Number.isFinite(Number(lh)) ? Number(lh) : null);
  const ls = common(items, (i: Item) => i.node.style.letterSpacing ?? "");
  const lsNum = ls === MIXED ? MIXED : ls === "" ? 0 : px(ls);
  const alignV = common(items, (i: Item) => i.node.style.textAlign ?? "left");
  const deco = common(items, (i: Item) => {
    const d = i.node.style.textDecoration ?? "";
    return d.includes("underline") ? "underline" : d.includes("line-through") ? "line-through" : "none";
  });
  const tcase = common(items, (i: Item) => i.node.style.textTransform ?? "none");
  return (
    <Section title={optional ? "Text style" : "Typography"}>
      <SelectField title="Font" value={famValue as Maybe<string>} options={famOptions} onChange={(f) => set({ fontFamily: f ? fontCss(f) : "" })} />
      <div className="dzp-grid2">
        <SelectField title="Weight" value={weight as Maybe<string>} options={WEIGHTS} onChange={(w) => set({ fontWeight: w })} />
        <NumField label={<Glyph name="text" />} title="Font size" min={1} max={999} value={size === MIXED ? MIXED : (size ?? null)} emptyText="Auto" onChange={(v) => set({ fontSize: `${v}px` })} />
      </div>
      <div className="dzp-grid2">
        <NumField
          label="LH"
          title="Line height (a number multiplies the size; above 4 is px)"
          value={lhNum}
          step={lhNum !== MIXED && lhNum !== null && lhNum <= 4 ? 0.05 : 1}
          emptyText={lh === "" ? "Auto" : String(lh)}
          onRaw={(t) => set({ lineHeight: t.toLowerCase() === "auto" ? "" : t })}
          onChange={(v) => set({ lineHeight: v <= 4 ? String(v) : `${v}px` })}
        />
        <NumField label="LS" title="Letter spacing (px; or type em)" value={lsNum === MIXED ? MIXED : (lsNum ?? null)} step={0.1} emptyText={ls === MIXED ? "" : String(ls)} onRaw={(t) => set({ letterSpacing: t })} onChange={(v) => set({ letterSpacing: v === 0 ? "" : `${v}px` })} />
      </div>
      <div className="dzp-row dzp-row--split">
        <IconChoice
          title="Text align"
          value={alignV as Maybe<string>}
          onChange={(a) => set({ textAlign: a === "left" ? "" : a })}
          items={[
            { value: "left", glyph: <Glyph name="t-left" />, title: "Align left" },
            { value: "center", glyph: <Glyph name="t-center" />, title: "Align centre" },
            { value: "right", glyph: <Glyph name="t-right" />, title: "Align right" },
            { value: "justify", glyph: <Glyph name="t-justify" />, title: "Justify" },
          ]}
        />
        <IconChoice
          title="Decoration"
          value={deco as Maybe<string>}
          onChange={(d) => set({ textDecoration: d === "none" ? "" : d })}
          items={[
            { value: "none", glyph: <Glyph name="none" />, title: "No decoration" },
            { value: "underline", glyph: <Glyph name="underline" />, title: "Underline" },
            { value: "line-through", glyph: <Glyph name="strike" />, title: "Strikethrough" },
          ]}
        />
      </div>
      <div className="dzp-row dzp-row--split">
        <IconChoice
          title="Case"
          value={tcase as Maybe<string>}
          onChange={(c) => set({ textTransform: c === "none" ? "" : c })}
          items={[
            { value: "none", glyph: <Glyph name="none" />, title: "As typed" },
            { value: "uppercase", glyph: <Glyph name="upper" />, title: "Upper case" },
            { value: "lowercase", glyph: <Glyph name="lower" />, title: "Lower case" },
            { value: "capitalize", glyph: <Glyph name="title" />, title: "Title Case" },
          ]}
        />
      </div>
      <ColorField title="Text colour" emptyText="Inherited" value={styleVal(items, "color")} onChange={(css) => set({ color: css })} />
    </Section>
  );
}

// ---------------------------------------------------------------- icon, image, input

function IconSection({ items }: { items: Item[] }) {
  const name = common(items, (i: Item) => i.node.icon ?? "");
  const size = common(items, (i: Item) => px(i.node.style.width) ?? 24);
  const stroke = common(items, (i: Item) => Number(i.node.style.strokeWidth ?? "2"));
  const set = styleSetter(items);
  return (
    <Section title="Icon">
      <Popover
        title="Icon"
        placement="left-start"
        width={300}
        trigger={(p) => (
          <button {...p} type="button" className="dzp-iconpick">
            <span className="dzp-iconpick__name">{name === MIXED ? "Mixed" : name || "Choose an icon"}</span>
            <Glyph name="chevron" size={14} />
          </button>
        )}
      >
        {(close) => (
          <IconGrid
            compact
            onPick={(icon) => {
              updateNodes(ids(items), (n) => {
                n.icon = icon;
                if (!n.name || n.name === n.icon || items.some((i) => i.node.name === i.node.icon)) n.name = icon;
              });
              close();
            }}
          />
        )}
      </Popover>
      <div className="dzp-grid2">
        <NumField label="Size" title="Icon size" min={4} max={512} value={size} onChange={(v) => set({ width: `${v}px`, height: `${v}px` })} />
        <NumField label="Line" title="Stroke width" min={0.5} max={4} step={0.25} value={stroke} onChange={(v) => set({ strokeWidth: v === 2 ? "" : String(v) })} />
      </div>
      <ColorField title="Icon colour" emptyText="Inherited" value={styleVal(items, "color")} onChange={(css) => set({ color: css })} />
    </Section>
  );
}

function ImageSection({ item }: { item: Item }) {
  const n = item.node;
  const replace = async () => {
    const file = await pickFile();
    const slug = getDesign().slug;
    if (!file || !slug) return;
    try {
      const att = await api.uploadAttachment(slug, file);
      updateNodes([item.id], (x) => {
        x.src = att.url;
      });
    } catch (e) {
      toast({ title: "Couldn't upload the image", body: (e as Error).message, tone: "error" });
    }
  };
  return (
    <Section title="Image">
      <Row>
        <TextInput title="Image source" className="dzp-grow" mono placeholder="https://…" value={n.src ?? ""} onCommit={(v) => updateNodes([item.id], (x) => void (x.src = v.trim() || undefined))} />
        <IconToggle title="Upload a new image" onClick={() => void replace()}>
          <Glyph name="plus" />
        </IconToggle>
      </Row>
      <Row label="Fit">
        <SelectField
          title="Image fit"
          className="dzp-grow"
          value={(n.style.objectFit ?? "fill") as string}
          options={[
            { value: "cover", label: "Fill (crop)" },
            { value: "contain", label: "Fit" },
            { value: "fill", label: "Stretch" },
            { value: "none", label: "Original size" },
            { value: "scale-down", label: "Scale down" },
          ]}
          onChange={(v) => setStyle([item.id], { objectFit: v })}
        />
      </Row>
      <Row label="Alt text">
        <TextInput title="Alt text" className="dzp-grow" placeholder="What the image shows" value={n.alt ?? ""} onCommit={(v) => updateNodes([item.id], (x) => void (x.alt = v))} />
      </Row>
    </Section>
  );
}

const INPUT_TYPES = ["text", "email", "password", "search", "tel", "url", "number", "date", "time", "checkbox", "radio", "range", "color"];

function InputSection({ items }: { items: Item[] }) {
  const a = (k: "placeholder" | "value" | "inputType") => common(items, (i: Item) => i.node.attrs?.[k] ?? "");
  const put = (k: "placeholder" | "value" | "inputType", v: string) =>
    updateNodes(ids(items), (n) => {
      n.attrs = { ...(n.attrs ?? {}), [k]: v || undefined };
    });
  return (
    <Section title="Field">
      <Row label="Placeholder">
        <TextInput title="Placeholder" className="dzp-grow" value={a("placeholder")} onCommit={(v) => put("placeholder", v)} />
      </Row>
      <Row label="Value">
        <TextInput title="Value" className="dzp-grow" value={a("value")} onCommit={(v) => put("value", v)} />
      </Row>
      {items.every((i) => i.node.tag === "input") && (
        <Row label="Type">
          <SelectField title="Input type" className="dzp-grow" value={(a("inputType") || "text") as Maybe<string>} options={INPUT_TYPES.map((t) => ({ value: t, label: t }))} onChange={(v) => put("inputType", v === "text" ? "" : v)} />
        </Row>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- tag, export

function TagSection({ items, type }: { items: Item[]; type: DesignNode["type"] }) {
  const tags = DESIGN_TAGS_BY_TYPE[type] ?? [];
  if (tags.length < 2) return null;
  const tag = common(items, (i: Item) => i.node.tag);
  return (
    <Section title="HTML">
      <Row label="Tag">
        <SelectField title="HTML tag" className="dzp-grow" value={tag as Maybe<DesignTag>} options={tags.map((t) => ({ value: t, label: `<${t}>` }))} onChange={(t) => updateNodes(ids(items), (n) => void (n.tag = t))} />
      </Row>
    </Section>
  );
}

function ExportSection({ items }: { items: Item[] }) {
  return (
    <Section title="Export">
      <div className="dzp-row">
        <button type="button" className="dzp-btn" onClick={() => void copyAsHtml(ids(items))}>
          Copy HTML
        </button>
        <button type="button" className="dzp-btn" disabled={items.length !== 1} onClick={() => openOverlay({ kind: "code", nodeId: items[0]!.id })}>
          <Glyph name="code" size={14} />
          View code
        </button>
      </div>
    </Section>
  );
}
