// The AI designer bar (docs/plans/design-canvas.md, "AI bar"), floating at the bottom centre of the canvas: a prompt,
// the platform (iOS, Android, Web) and device, the model, and frames attached to rework (the selection, or "Ask AI to
// change this" from the context menu). Generate starts a `design` thread; the bar then follows it: its live line, its
// last message, how long it has run, and Open thread. While T3 is not connected the thread waits in the outbox and the
// bar says how to connect. Frames the agent writes pulse briefly on the canvas, with "Show" to fly to the last one.
// An empty canvas gets a few starting prompts.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { DESIGN_DEVICES, defaultDevice, designDevice, type DesignPlatform } from "../../../../src/shared/design";
import type { Task } from "../../../../src/shared/types";
import { api } from "../../api";
import { navigate, paths } from "../../router";
import { upsertTask, useCatalog, useTask, useTasks } from "../../state";
import { StationLine, plainText } from "../../task";
import { Button, Icon, IconButton, Menu, ModelPicker, Segmented, Spinner, cx, toast, useIsPhone, type MenuItem } from "../../ui";
import { select, selectionFrameIds, zoomToSelection } from "../ops";
import { framesInOrder, useDesign } from "../store";
import { consumeAiFocus, useDesignUi } from "../uiStore";
import { followTask, setAiPrefs, unfollowTask, useAi } from "./aiStore";
import { ACTIVE_STATES } from "./status";
import "./flows.css";

const PLATFORMS: { id: DesignPlatform; label: string }[] = [
  { id: "ios", label: "iOS" },
  { id: "android", label: "Android" },
  { id: "web", label: "Web" },
];

const SUGGESTIONS: { label: string; text: string; platform: DesignPlatform }[] = [
  { label: "Habit tracker", text: "A habit tracker: today's habits, a habit's streak, settings", platform: "ios" },
  { label: "Sign in and sign up", text: "Sign in, sign up and a forgotten password screen", platform: "ios" },
  { label: "Landing page", text: "A landing page for a note-taking app, with a hero, features and pricing", platform: "web" },
  { label: "Dashboard", text: "An admin dashboard with a revenue chart and a table of recent orders", platform: "web" },
];

/** States where the design thread is not finished. */
const OPEN_STATES = new Set<Task["state"]>([...ACTIVE_STATES, "waiting-t3", "needs-you"]);

/** The most common platform of the frames, or null on an empty canvas. */
function canvasPlatform(): DesignPlatform | null {
  const counts = new Map<DesignPlatform, number>();
  for (const f of framesInOrder()) counts.set(f.platform, (counts.get(f.platform) ?? 0) + 1);
  let best: DesignPlatform | null = null;
  for (const [p, n] of counts) if (!best || n > (counts.get(best) ?? 0)) best = p;
  return best;
}

/** The design thread the bar shows: the one it started (kept across reloads), else one still running. */
function useFollowedTask(slug: string): Task | null {
  const followed = useAi((s) => s.followed[slug] ?? null);
  const dismissed = useAi((s) => s.dismissed[slug] ?? null);
  const { data: tasks } = useTasks(slug);
  const own = useTask(followed).data;
  if (followed) return own && own.kind === "design" ? own : null;
  return tasks?.find((t) => t.kind === "design" && OPEN_STATES.has(t.state) && t.id !== dismissed) ?? null;
}

export function AiBar() {
  const slug = useDesign((s) => s.slug);
  if (!slug) return null;
  return (
    <>
      <ArrivalPulses />
      <Bar slug={slug} />
    </>
  );
}

function Bar({ slug }: { slug: string }) {
  const phone = useIsPhone();
  const empty = useDesign((s) => s.order.length === 0);
  const frames = useDesign((s) => s.frames);
  useDesign((s) => s.selection); // the Attach button follows the selection
  const focusReq = useDesignUi((s) => s.aiFocus);
  const prefs = useAi((s) => s.prefs);
  const phoneOpen = useAi((s) => s.phoneOpen);
  const catalog = useCatalog();
  const task = useFollowedTask(slug);
  const [prompt, setPrompt] = useState("");
  const [platform, setPlatform] = useState<DesignPlatform>(() => prefs.platform ?? canvasPlatform() ?? "ios");
  const [device, setDevice] = useState<string>(() => (designDevice(prefs.device)?.platform === platform ? prefs.device! : defaultDevice(platform).id));
  const [attached, setAttached] = useState<string[]>([]);
  const [focused, setFocused] = useState(false);
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  // "Ask AI to change this", the AI tool: attach those frames and focus the prompt.
  useEffect(() => {
    if (!focusReq) return;
    if (focusReq.frameIds.length) setAttached((a) => [...new Set([...a, ...focusReq.frameIds])]);
    useAi.setState({ phoneOpen: true });
    requestAnimationFrame(() => ref.current?.focus());
    consumeAiFocus();
  }, [focusReq]);

  // Attached frames that were deleted fall off.
  const live = attached.filter((id) => frames[id]);

  const autosize = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  };
  useEffect(autosize, [prompt]);

  const open = focused || !!prompt.trim() || live.length > 0;
  const choosePlatform = (p: DesignPlatform) => {
    setPlatform(p);
    const d = designDevice(device)?.platform === p ? device : defaultDevice(p).id;
    setDevice(d);
    setAiPrefs({ platform: p, device: d });
  };
  const deviceItems: MenuItem[] = DESIGN_DEVICES.filter((d) => d.platform === platform).map((d) => ({
    id: d.id,
    label: d.label,
    hint: `${d.width} × ${d.height}`,
    checked: d.id === device,
    onSelect: () => {
      setDevice(d.id);
      setAiPrefs({ device: d.id });
    },
  }));
  const selFrames = selectionFrameIds().filter((id) => !live.includes(id));
  const canSend = !sending && (!!prompt.trim() || live.length > 0);

  const generate = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      const t = await api.generateDesign(slug, { prompt: prompt.trim(), platform, device, frameIds: live.length ? live : undefined, model: prefs.model });
      upsertTask(t);
      followTask(slug, t.id);
      setPrompt("");
      setAttached([]);
      ref.current?.blur();
    } catch (e) {
      toast({ title: "Couldn't start the AI designer", body: (e as Error).message, tone: "error" });
    } finally {
      setSending(false);
    }
  };

  const onKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    e.stopPropagation();
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void generate();
    } else if (e.key === "Escape") {
      e.preventDefault();
      ref.current?.blur();
    }
  };

  // Phones: the bar opens from the AI tool; a running thread still shows its line.
  if (phone && !phoneOpen && !open) {
    return task ? (
      <div className="dz-ai dz-ai--peek" data-dz-ui="">
        <div className="dz-ai__card">
          <ThreadRow task={task} slug={slug} compact />
        </div>
      </div>
    ) : null;
  }

  return (
    <div
      className={cx("dz-ai", open && "is-open")}
      data-dz-ui=""
      onBlur={(e) => {
        if (!cardRef.current?.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      {empty && !task && !prompt && !open && (
        <div className="dz-ai__suggest" role="list" aria-label="Ideas to start from">
          {SUGGESTIONS.map((s) => (
            <button
              key={s.label}
              type="button"
              role="listitem"
              className="dz-ai__idea"
              title={s.text}
              onClick={() => {
                setPrompt(s.text);
                choosePlatform(s.platform);
                requestAnimationFrame(() => ref.current?.focus());
              }}
            >
              {s.label}
            </button>
          ))}
        </div>
      )}
      <div ref={cardRef} className="dz-ai__card">
        {task && <ThreadRow task={task} slug={slug} />}
        {live.length > 0 && (
          <div className="dz-ai__attached" aria-label="Frames to rework">
            <span className="dz-ai__attached-label">Rework</span>
            {live.map((id) => (
              <span key={id} className="dz-ai__frame">
                <Icon name="frame" size={12} />
                <span className="dz-ai__frame-name">{frames[id]!.name}</span>
                <button type="button" className="dz-ai__frame-x" aria-label={`Don't rework ${frames[id]!.name}`} onClick={() => setAttached((a) => a.filter((x) => x !== id))}>
                  <Icon name="x" size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="dz-ai__input-row">
          <Icon name="sparkle" size={15} className="dz-ai__spark" />
          <textarea
            ref={ref}
            className="dz-ai__input"
            rows={1}
            value={prompt}
            placeholder={live.length ? "What should change?" : "Describe a screen or an app…"}
            aria-label="Describe a screen or an app"
            maxLength={8000}
            onChange={(e) => setPrompt(e.target.value)}
            onFocus={() => setFocused(true)}
            onKeyDown={onKey}
          />
          {!open && (
            <IconButton icon="send" label="Generate" size="sm" variant="primary" disabled={!canSend} onClick={() => void generate()} className="dz-ai__go" />
          )}
        </div>
        {open && (
          <div className="dz-ai__row">
            <Segmented<DesignPlatform> label="Platform" size="sm" value={platform} onChange={choosePlatform} items={PLATFORMS} />
            <Menu
              label="Device"
              placement="top-start"
              width={240}
              items={deviceItems}
              trigger={(p, { open: o }) => (
                <button {...p} type="button" className={cx("dz-ai__device", o && "is-pressed")}>
                  <Icon name={designDevice(device)?.kind === "desktop" ? "monitor" : designDevice(device)?.kind === "tablet" ? "tablet" : "phone"} size={13} />
                  <span>{designDevice(device)?.label ?? "Device"}</span>
                  <Icon name="chevron-down" size={12} />
                </button>
              )}
            />
            {selFrames.length > 0 && (
              <Button size="sm" variant="ghost" icon="paperclip" onClick={() => setAttached((a) => [...a, ...selFrames])} title="Attach the selected frames: the designer reworks them">
                {phone ? "Attach" : selFrames.length > 1 ? `Attach ${selFrames.length} frames` : "Attach frame"}
              </Button>
            )}
            <span className="dz-ai__spacer" />
            <ModelPicker value={prefs.model} onChange={(m) => setAiPrefs({ model: m })} catalog={catalog} size="sm" placement="top-end" className="dz-ai__model" />
            <Button size="sm" variant="primary" icon={sending ? undefined : "send"} loading={sending} disabled={!canSend} onClick={() => void generate()}>
              Generate
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/** The followed design thread: state, live line, last message, Open thread. */
function ThreadRow({ task, slug, compact }: { task: Task; slug: string; compact?: boolean }) {
  const written = useDesign((s) => Object.values(s.frames).filter((f) => f.updatedBy.taskId === task.id).length);
  const last = useAi((s) => s.lastArrival);
  const lastName = useDesign((s) => (last ? s.frames[last.frameId]?.name : undefined));
  const msg = task.thread?.latestMessage && task.thread.latestMessage.role !== "user" ? plainText(task.thread.latestMessage.text) : "";
  const working = ACTIVE_STATES.includes(task.state);
  const done = task.state === "answered";
  const openThread = () => navigate(paths.task(slug, task.number));
  const show = (id: string) => {
    select([id]);
    requestAnimationFrame(() => zoomToSelection());
  };

  let line: ReactNode;
  let sub = msg;
  if (task.state === "waiting-t3") {
    line = <span className="dz-ai__state">Waiting for T3</span>;
    sub = "T3 is not connected. The thread starts by itself once it is.";
  } else if (task.state === "needs-you") line = <span className="dz-ai__state dz-ai__state--needs">The designer is waiting on you.</span>;
  else if (task.state === "failed") line = <span className="dz-ai__state dz-ai__state--error">{task.error?.split("\n")[0] || "The thread failed."}</span>;
  else if (done) line = <span className="dz-ai__state">Done. {written === 1 ? "1 frame" : `${written} frames`} on the canvas.</span>;
  else if (working) line = <StationLine task={task} compact className="dz-ai__station" />;
  else line = <span className="dz-ai__state">{task.state === "discarded" ? "Discarded." : "Stopped."}</span>;

  return (
    <div className={cx("dz-ai__thread", compact && "is-compact")} role="status" aria-live="polite">
      <div className="dz-ai__thread-head">
        <span className={cx("dz-ai__badge", working && "is-working", task.state === "waiting-t3" && "is-waiting", done && "is-done", task.state === "failed" && "is-failed")} aria-hidden="true">
          {working ? <Spinner size={12} /> : <Icon name={done ? "check" : task.state === "waiting-t3" ? "clock" : task.state === "failed" ? "error" : task.state === "needs-you" ? "bell" : "sparkle"} size={12} />}
        </span>
        <span className="dz-ai__title">Design #{task.number}</span>
        <span className="dz-ai__line">{line}</span>
        <span className="dz-ai__actions">
          {last && lastName && working && !compact && (
            <Button size="sm" variant="ghost" onClick={() => show(last.frameId)} title={`Show ${lastName}`}>
              Show
            </Button>
          )}
          {task.state === "waiting-t3" && !compact && (
            <Button size="sm" variant="ghost" icon="plug" onClick={() => navigate(paths.settings("overview"))}>
              Connect T3
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={openThread}>
            Open thread
          </Button>
          {!OPEN_STATES.has(task.state) && <IconButton icon="x" label="Close" size="sm" onClick={() => unfollowTask(slug)} />}
        </span>
      </div>
      {sub && !compact && <p className="dz-ai__msg">{sub}</p>}
    </div>
  );
}

/** Frames an agent just wrote: a ring that fades out around each, in screen space over the canvas. */
function ArrivalPulses() {
  const arrivals = useAi((s) => s.arrivals);
  const viewport = useDesign((s) => s.viewport);
  const frames = useDesign((s) => s.frames);
  const ids = useMemo(() => Object.keys(arrivals).filter((id) => frames[id]), [arrivals, frames]);
  if (!ids.length) return null;
  return (
    <div className="dz-pulses" aria-hidden="true">
      {ids.map((id) => {
        const f = frames[id]!;
        return (
          <span
            key={`${id}-${arrivals[id]}`}
            className="dz-pulse"
            style={{ left: f.x * viewport.zoom + viewport.x, top: f.y * viewport.zoom + viewport.y, width: f.width * viewport.zoom, height: f.height * viewport.zoom }}
          />
        );
      })}
    </div>
  );
}
