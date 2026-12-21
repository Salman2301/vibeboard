// The design page on a phone (docs/plans/design-canvas.md, "Layout", Phone): the canvas takes the whole screen; the top
// bar keeps Play and Build; a bottom strip holds the tools (select, hand, frame, text, shape), the AI bar's toggle,
// and Layers and Inspect, which open the left panel and the inspector as bottom sheets. Guests get select, hand,
// Layers and Inspect. Touch gestures are the canvas's own (one finger pans empty canvas, two fingers pinch).
import type { ReactNode } from "react";
import { Button, IconButton, Menu, Sheet, type IconName, type MenuItem } from "../../ui";
import { selectionFrameIds, setTool } from "../ops";
import { framesInOrder, useDesign, type Tool } from "../store";
import { focusAi, openOverlay, setSheet, useDesignUi } from "../uiStore";
import { setPhoneAiOpen, useAi } from "./aiStore";
import "./flows.css";

/** Play from the selection's frame, the start frame or the first one. */
export function playFromHere(): void {
  const frames = framesInOrder();
  const id = selectionFrameIds()[0] ?? frames.find((f) => f.start && f.kind !== "note")?.id ?? frames.find((f) => f.kind !== "note")?.id;
  if (id) openOverlay({ kind: "play", frameId: id });
}

/** Build the selected screens, else every screen frame. */
export function buildFromHere(): void {
  const sel = selectionFrameIds();
  openOverlay({ kind: "build", frameIds: sel.length ? sel : framesInOrder().filter((f) => f.kind === "screen").map((f) => f.id) });
}

/** The top bar's right side on phones: Play and Build. */
export function PhoneActions() {
  const status = useDesign((s) => s.status);
  const readOnly = useDesign((s) => s.readOnly);
  const count = useDesign((s) => s.order.length);
  if (status !== "ready") return null;
  return (
    <>
      <IconButton icon="play" label="Play" size="sm" disabled={!count} onClick={playFromHere} />
      {!readOnly && (
        <Button variant="primary" size="sm" icon="zap" disabled={!count} onClick={buildFromHere}>
          Build
        </Button>
      )}
    </>
  );
}

const TOOLS: { tool: Tool; icon: IconName; label: string }[] = [
  { tool: "move", icon: "cursor", label: "Select" },
  { tool: "hand", icon: "hand", label: "Hand" },
  { tool: "frame", icon: "frame", label: "Frame" },
  { tool: "text", icon: "type", label: "Text" },
];

const SHAPES: { tool: Tool; icon: IconName; label: string }[] = [
  { tool: "rect", icon: "square", label: "Rectangle" },
  { tool: "ellipse", icon: "circle", label: "Ellipse" },
  { tool: "line", icon: "line", label: "Line" },
];

/** The bottom strip of tools and panels. */
export function PhoneStrip() {
  const tool = useDesign((s) => s.tool);
  const readOnly = useDesign((s) => s.readOnly);
  const sheet = useDesignUi((s) => s.sheet);
  const aiOpen = useAi((s) => s.phoneOpen);
  const shape = SHAPES.find((s) => s.tool === tool);
  const shapeItems: MenuItem[] = SHAPES.map((s) => ({ id: s.tool, label: s.label, icon: s.icon, checked: s.tool === tool, onSelect: () => setTool(s.tool) }));
  return (
    <div className="dz-strip" role="toolbar" aria-label="Tools" data-dz-ui="">
      {(readOnly ? TOOLS.slice(0, 2) : TOOLS).map((t) => (
        <IconButton key={t.tool} icon={t.icon} label={t.label} pressed={tool === t.tool} onClick={() => setTool(t.tool)} />
      ))}
      {!readOnly && (
        <Menu
          label="Shapes"
          placement="top"
          width={200}
          items={shapeItems}
          trigger={(p) => <IconButton {...p} icon={shape?.icon ?? "square"} label="Shape" pressed={!!shape} tooltip={false} />}
        />
      )}
      <span className="dz-strip__sep" aria-hidden="true" />
      {!readOnly && <IconButton icon="sparkle" label="AI designer" pressed={aiOpen} onClick={() => (aiOpen ? setPhoneAiOpen(false) : focusAi())} />}
      <IconButton icon="layers" label="Layers" pressed={sheet === "layers"} onClick={() => setSheet(sheet === "layers" ? null : "layers")} />
      <IconButton icon="pen" label="Inspect" pressed={sheet === "inspect"} onClick={() => setSheet(sheet === "inspect" ? null : "inspect")} />
    </div>
  );
}

/** Layers and the inspector as bottom sheets. */
export function PhoneSheets({ layers, inspector }: { layers: ReactNode; inspector: ReactNode }) {
  const sheet = useDesignUi((s) => s.sheet);
  const close = () => setSheet(null);
  return (
    <>
      <Sheet open={sheet === "layers"} onClose={close} title="Layers" height="half" className="dz-sheet dz-sheet--layers">
        {layers}
      </Sheet>
      <Sheet open={sheet === "inspect"} onClose={close} title="Inspect" height="half" className="dz-sheet dz-sheet--inspect">
        {inspector}
      </Sheet>
    </>
  );
}
