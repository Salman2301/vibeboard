// The design canvas page (/p/:slug/design, docs/plans/design-canvas.md "The editor"): the shell's 44px top bar with
// the tools in the middle and zoom, save state, Play and Build on the right; a resizable left panel (layers), the
// canvas, a resizable right panel (inspector), the floating AI bar, the context menu and the flows' overlays.
// Loading, error and empty states live here. Phones (flows/PhoneLayout.tsx) get the canvas full screen, Play and
// Build in the top bar, a bottom strip of tools, and Layers and the inspector as sheets. Owner edits; guests look.
import { useCallback, useEffect, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { TopBar } from "../shell/TopBar";
import { useViewer } from "../state";
import { Button, ErrorState, Spinner, cx, useIsPhone, type IconName } from "../ui";
import { Canvas } from "./canvas/Canvas";
import { boxAtPoint } from "./canvas/interactions";
import { useDesignClipboard } from "./clipboard";
import { ContextMenu } from "./ContextMenu";
import { clientToWorld } from "./dom";
import { AiBar } from "./flows/AiBar";
import { DesignOverlays } from "./flows/Overlays";
import { PhoneActions, PhoneSheets, PhoneStrip } from "./flows/PhoneLayout";
import { insertImageFiles } from "./images";
import { useDesignKeys } from "./keys";
import { createFrame, zoomToFit, zoomToSelection } from "./ops";
import { LeftPanel } from "./panels/LeftPanel";
import { Inspector } from "./panels/Inspector";
import { DesignActions, DesignToolbar } from "./panels/Toolbar";
import { getDesign, setDesign, useDesign } from "./store";
import { loadDesign, useSyncLifecycle } from "./sync";
import { resetDesignUi } from "./uiStore";
import "./design.css";

const VIEW_KEY = (slug: string) => `vibeboard:design:view:${slug}`;

/** Restore the saved camera of this project's canvas, or fit everything. */
function initViewport(slug: string): void {
  try {
    const saved = JSON.parse(localStorage.getItem(VIEW_KEY(slug)) ?? "null") as { x?: unknown; y?: unknown; zoom?: unknown } | null;
    if (saved && typeof saved.x === "number" && typeof saved.y === "number" && typeof saved.zoom === "number" && Number.isFinite(saved.x + saved.y + saved.zoom) && saved.zoom > 0) {
      setDesign({ viewport: { x: saved.x, y: saved.y, zoom: Math.max(0.02, Math.min(64, saved.zoom)) } });
      return;
    }
  } catch {
    /* fall through */
  }
  zoomToFit();
}

/** Save the camera (debounced) while the canvas is open. */
function useViewportPersistence(slug: string): void {
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const unsub = useDesign.subscribe((s, prev) => {
      if (s.viewport === prev.viewport || s.slug !== slug || s.status !== "ready") return;
      if (t) clearTimeout(t);
      t = setTimeout(() => {
        try {
          localStorage.setItem(VIEW_KEY(slug), JSON.stringify(getDesign().viewport));
        } catch {
          /* private mode */
        }
      }, 400);
    });
    return () => {
      unsub();
      if (t) clearTimeout(t);
    };
  }, [slug]);
}

// ---------------------------------------------------------------- resizable side panels

function useSideWidth(key: string, def: number, min: number, max: number): [number, (w: number, persist?: boolean) => void] {
  const storage = `vibeboard:design:${key}-w`;
  const [w, setW] = useState(() => {
    const n = Number(localStorage.getItem(storage));
    return Number.isFinite(n) && n >= min && n <= max ? n : def;
  });
  const set = useCallback(
    (next: number, persist = true) => {
      const c = Math.round(Math.max(min, Math.min(max, next)));
      setW(c);
      if (persist)
        try {
          localStorage.setItem(storage, String(c));
        } catch {
          /* private mode */
        }
    },
    [storage, min, max],
  );
  return [w, set];
}

function SideHandle({ side, width, onWidth, label }: { side: "left" | "right"; width: number; onWidth: (w: number, persist?: boolean) => void; label: string }) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    start.current = { x: e.clientX, w: width };
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const d = e.clientX - start.current.x;
    onWidth(start.current.w + (side === "left" ? d : -d), false);
  };
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const d = e.clientX - start.current.x;
    onWidth(start.current.w + (side === "left" ? d : -d), true);
    start.current = null;
  };
  return (
    <div
      className={cx("dz-side-handle", `dz-side-handle--${side}`)}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") onWidth(width + (side === "left" ? -16 : 16));
        if (e.key === "ArrowRight") onWidth(width + (side === "left" ? 16 : -16));
      }}
    />
  );
}

// ---------------------------------------------------------------- empty state

const PRESETS: { label: string; device: string; icon: IconName }[] = [
  { label: "iPhone", device: "iphone-16-pro", icon: "phone" },
  { label: "Android", device: "pixel-9", icon: "phone" },
  { label: "Desktop", device: "desktop", icon: "monitor" },
];

function EmptyCanvas() {
  const readOnly = useDesign((s) => s.readOnly);
  const place = (device: string) => {
    createFrame({ device });
    requestAnimationFrame(() => zoomToSelection());
  };
  return (
    <div className="dz-empty" data-dz-ui="">
      <div className="dz-empty__card">
        <h2 className="dz-empty__title">{readOnly ? "Nothing designed yet" : "Start a design"}</h2>
        {readOnly ? (
          <p className="dz-empty__body">The owner has not drawn any frames yet.</p>
        ) : (
          <>
            <p className="dz-empty__body">
              Draw a frame with <kbd className="kbd">F</kbd>, pick a device, or describe the screen in the bar below.
            </p>
            <div className="dz-empty__presets">
              {PRESETS.map((p) => (
                <Button key={p.device} icon={p.icon} onClick={() => place(p.device)}>
                  {p.label}
                </Button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- page

export function DesignPage({ project }: { project: string }) {
  const viewer = useViewer();
  const readOnly = viewer?.role !== "owner";
  const phone = useIsPhone();
  const status = useDesign((s) => s.status);
  const error = useDesign((s) => s.error);
  const empty = useDesign((s) => s.order.length === 0);
  const [leftW, setLeftW] = useSideWidth("left", 240, 180, 420);
  const [rightW, setRightW] = useSideWidth("right", 260, 220, 420);
  const [drop, setDrop] = useState(false);

  useEffect(() => {
    resetDesignUi();
    void loadDesign(project, readOnly);
  }, [project, readOnly]);
  useDesignKeys();
  useDesignClipboard();
  useSyncLifecycle();
  useViewportPersistence(project);

  const onDrop = (e: DragEvent) => {
    setDrop(false);
    const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith("image/"));
    if (!files.length || readOnly) return;
    e.preventDefault();
    const at = clientToWorld(e.clientX, e.clientY);
    void insertImageFiles(files, at, boxAtPoint(e.clientX, e.clientY) ?? undefined);
  };

  let main: ReactNode;
  if (status === "error")
    main = <ErrorState size="page" title="Couldn't load the canvas" error={error} onRetry={() => void loadDesign(project, readOnly)} />;
  else if (status !== "ready")
    main = (
      <div className="dz-loading">
        <Spinner size={18} label="Loading the canvas" />
      </div>
    );
  else
    main = (
      <Canvas onMount={() => initViewport(project)}>
        {empty && <EmptyCanvas />}
        {!readOnly && <AiBar />}
        {phone && <PhoneStrip />}
      </Canvas>
    );

  return (
    <>
      <TopBar project={project} title="Design" center={phone ? undefined : <DesignToolbar />} actions={phone ? <PhoneActions /> : <DesignActions />} />
      <div className={cx("dz-page", phone && "dz-page--phone")}>
        {!phone && (
          <aside className="dz-side dz-side--left" style={{ width: leftW }} aria-label="Layers">
            {status === "ready" && <LeftPanel />}
            <SideHandle side="left" width={leftW} onWidth={setLeftW} label="Resize the layers" />
          </aside>
        )}
        <main
          id="main"
          className={cx("dz-main", drop && "is-drop")}
          onDragOver={(e) => {
            if (readOnly || !e.dataTransfer.types.includes("Files")) return;
            e.preventDefault();
            setDrop(true);
          }}
          onDragLeave={() => setDrop(false)}
          onDrop={onDrop}
        >
          {main}
        </main>
        {!phone && (
          <aside className="dz-side dz-side--right" style={{ width: rightW }} aria-label="Inspector">
            {status === "ready" && <Inspector />}
            <SideHandle side="right" width={rightW} onWidth={setRightW} label="Resize the inspector" />
          </aside>
        )}
      </div>
      {phone && status === "ready" && <PhoneSheets layers={<LeftPanel />} inspector={<Inspector />} />}
      <ContextMenu />
      {status === "ready" && <DesignOverlays />}
    </>
  );
}
