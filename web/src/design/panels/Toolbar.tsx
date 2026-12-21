// The design page's top bar parts (docs/plans/design-canvas.md, "Layout"). DesignToolbar, in the bar's centre: back to
// the board, then the tools: move (V), hand (H), frame (F, with the device presets by platform), the shapes
// (R, O, L in one menu), text (T) and image (I), each with its shortcut in the tooltip. DesignActions, on the right:
// the save state, the zoom menu, Play, Code and the primary Build button (the Build dialog with the selected
// screens, else every screen).
import { DESIGN_DEVICES, type DesignPlatform } from "../../../../src/shared/design";
import { navigate, paths } from "../../router";
import { Button, IconButton, Menu, Tooltip, cx, type IconName, type MenuItem } from "../../ui";
import { pickImage } from "../images";
import { selectionFrameIds, setTool, zoomBy, zoomTo, zoomToFit, zoomToSelection } from "../ops";
import { SaveState } from "../SaveState";
import { framesInOrder, getDesign, setDesign, useDesign, type Tool } from "../store";
import { openOverlay } from "../uiStore";
import { Glyph } from "./fields";
import "./panels.css";

const PLATFORM_LABEL: Record<DesignPlatform, string> = { ios: "iOS", android: "Android", web: "Web" };
const SHAPES: { tool: Tool; icon: IconName; label: string; key: string }[] = [
  { tool: "rect", icon: "square", label: "Rectangle", key: "r" },
  { tool: "ellipse", icon: "circle", label: "Ellipse", key: "o" },
  { tool: "line", icon: "line", label: "Line", key: "l" },
];
let lastShape: Tool = "rect";

function ToolButton({ tool, icon, label, keys, active }: { tool: Tool; icon: IconName; label: string; keys: string; active: boolean }) {
  return <IconButton icon={icon} label={label} shortcut={keys} size="sm" pressed={active} onClick={() => setTool(tool)} />;
}

export function DesignToolbar() {
  const tool = useDesign((s) => s.tool);
  const readOnly = useDesign((s) => s.readOnly);
  const slug = useDesign((s) => s.slug);
  const device = useDesign((s) => s.frameDevice);
  const shape = SHAPES.find((s) => s.tool === tool) ?? SHAPES.find((s) => s.tool === lastShape) ?? SHAPES[0]!;
  if (SHAPES.some((s) => s.tool === tool)) lastShape = tool;

  const deviceItems: MenuItem[] = [];
  for (const p of ["ios", "android", "web"] as DesignPlatform[]) {
    deviceItems.push({ type: "label", label: PLATFORM_LABEL[p] });
    for (const d of DESIGN_DEVICES.filter((x) => x.platform === p))
      deviceItems.push({
        id: d.id,
        label: d.label,
        icon: d.kind === "desktop" ? "monitor" : d.kind === "tablet" ? "tablet" : "phone",
        hint: `${d.width} × ${d.height}`,
        checked: d.id === device,
        onSelect: () => {
          setDesign({ frameDevice: d.id });
          setTool("frame");
        },
      });
  }
  const shapeItems: MenuItem[] = SHAPES.map((s) => ({ id: s.tool, label: s.label, icon: s.icon, shortcut: s.key, checked: tool === s.tool, onSelect: () => setTool(s.tool) }));

  return (
    <div className="dzp-toolbar">
      {slug && (
        <IconButton icon="arrow-left" label="Back to the board" size="sm" className="dzp-toolbar__back" onClick={() => navigate(paths.board(slug))} />
      )}
      {!readOnly && (
        <div className="dzp-tools" role="toolbar" aria-label="Tools">
          <ToolButton tool="move" icon="cursor" label="Move" keys="v" active={tool === "move"} />
          <ToolButton tool="hand" icon="hand" label="Hand" keys="h" active={tool === "hand"} />
          <span className="dzp-tools__split">
            <ToolButton tool="frame" icon="frame" label="Frame" keys="f" active={tool === "frame"} />
            <Menu
              label="Frame presets"
              placement="bottom"
              width={260}
              items={deviceItems}
              trigger={(p) => (
                <button {...p} type="button" className="dzp-tools__caret" aria-label="Frame presets" title="Frame presets">
                  <Glyph name="chevron" size={10} />
                </button>
              )}
            />
          </span>
          <span className="dzp-tools__split">
            <ToolButton tool={shape.tool} icon={shape.icon} label={shape.label} keys={shape.key} active={SHAPES.some((s) => s.tool === tool)} />
            <Menu
              label="Shapes"
              placement="bottom"
              width={200}
              items={shapeItems}
              trigger={(p) => (
                <button {...p} type="button" className="dzp-tools__caret" aria-label="Shapes" title="Shapes">
                  <Glyph name="chevron" size={10} />
                </button>
              )}
            />
          </span>
          <ToolButton tool="text" icon="type" label="Text" keys="t" active={tool === "text"} />
          <IconButton icon="image" label="Image" shortcut="i" size="sm" pressed={tool === "image"} onClick={pickImage} />
        </div>
      )}
    </div>
  );
}

/** The frames Build starts with: the selected screens, else every screen frame. */
export function buildFrameIds(): string[] {
  const frames = framesInOrder();
  const sel = selectionFrameIds().filter((id) => frames.find((f) => f.id === id)?.kind === "screen");
  return sel.length ? sel : frames.filter((f) => f.kind === "screen").map((f) => f.id);
}

export function DesignActions() {
  const zoom = useDesign((s) => s.viewport.zoom);
  const status = useDesign((s) => s.status);
  const readOnly = useDesign((s) => s.readOnly);
  const count = useDesign((s) => s.order.length);
  const hasSel = useDesign((s) => s.selection.length > 0);
  const screens = useDesign((s) => s.order.filter((id) => s.frames[id]?.kind === "screen").length);
  if (status !== "ready") return null;
  const zoomItems: MenuItem[] = [
    { id: "in", label: "Zoom in", shortcut: "mod+=", onSelect: () => zoomBy(1.25) },
    { id: "out", label: "Zoom out", shortcut: "mod+-", onSelect: () => zoomBy(0.8) },
    { type: "separator" },
    { id: "100", label: "Zoom to 100%", shortcut: "mod+0", onSelect: () => zoomTo(1) },
    { id: "fit", label: "Zoom to fit", shortcut: "shift+1", disabled: !count, onSelect: zoomToFit },
    { id: "sel", label: "Zoom to selection", shortcut: "shift+2", disabled: !hasSel, onSelect: zoomToSelection },
  ];
  const play = () => {
    const frames = framesInOrder();
    const id = selectionFrameIds()[0] ?? frames.find((f) => f.start)?.id ?? frames[0]?.id;
    if (id) openOverlay({ kind: "play", frameId: id });
  };
  const code = () => {
    const s = getDesign();
    const id = s.selection[0] ?? s.order[0];
    if (id) openOverlay({ kind: "code", nodeId: id });
  };
  return (
    <div className="dzp-actions">
      <SaveState />
      <Menu
        label="Zoom"
        placement="bottom-end"
        width={220}
        items={zoomItems}
        trigger={(p) => (
          <button {...p} type="button" className={cx("dzp-zoom")} aria-label="Zoom">
            <span>{zoom < 0.1 ? (Math.round(zoom * 1000) / 10).toFixed(1) : Math.round(zoom * 100)}%</span>
            <Glyph name="chevron" size={10} className="dzp-zoom__caret" />
          </button>
        )}
      />
      <IconButton icon="play" label="Play" size="sm" disabled={!count} onClick={play} />
      <IconButton icon="code" label="Code" size="sm" disabled={!count} onClick={code} />
      {!readOnly && (
        <Tooltip label={screens ? (hasSel ? "Build the selected screens" : "Build every screen") : "Draw a screen frame first"}>
          <span className="dzp-build-wrap">
            <Button variant="primary" size="sm" icon="zap" disabled={!screens} onClick={() => openOverlay({ kind: "build", frameIds: buildFrameIds() })}>
              Build
            </Button>
          </span>
        </Tooltip>
      )}
    </div>
  );
}
