// "How to get here" in the version viewer (docs/plans/screen-flows-and-store.md, "Screens and their flows" 4): the
// steps of the flow that owns the screen, up to its screenshot, read from the flow file at discovery. Steps that land
// on another screen of the board link to its viewer; the owner can open the flow's source (and the files it runs) in
// the code viewer. Guests see the list read-only, never the paths of the files a flow runs.
// Desktop: a side panel beside the stage that folds to a rail; phones: a section under the shot's info.
import { useMemo } from "react";
import type { BoardScreen, Flow, FlowStep } from "../../../src/shared/types";
import { openCode } from "../code/store";
import { Badge, Button, Icon, IconButton, cx, plural } from "../ui";
import { useBoardCtx } from "./context";
import { STEP_ICON, duplicateNote, wayIn, type WayStep } from "./screenSteps";
import { roleTitle } from "./roles";
import "./flowsteps.css";

export interface FlowStepsProps {
  screen: BoardScreen;
  flow: Flow;
  open: boolean;
  onToggle: () => void;
  /** side: a panel beside the stage (desktop) · stacked: a section under the stage (phones). */
  variant: "side" | "stacked";
}

/** The base name of a repo-relative path, for compact owner hints. */
const baseName = (path: string) => path.split("/").pop() ?? path;

export function FlowSteps({ screen, flow, open, onToggle, variant }: FlowStepsProps) {
  const ctx = useBoardCtx();
  const way = useMemo(() => wayIn(flow, screen, ctx.board.screens), [flow, screen, ctx.board.screens]);
  const count = way.steps.length;
  const title = "How to get here";

  if (variant === "side" && !open) {
    return (
      <aside className="flow-steps flow-steps--rail" aria-label={title}>
        <IconButton icon="logs" label={`Show how to get here${count ? ` (${plural(count, "step")})` : ""}`} size="sm" onClick={onToggle} aria-expanded={false} />
      </aside>
    );
  }

  const head =
    variant === "side" ? (
      <div className="flow-steps__head">
        <h3 className="flow-steps__title">{title}</h3>
        {count > 0 && <span className="flow-steps__count">{plural(count, "step")}</span>}
        <IconButton icon="chevron-right" label="Hide how to get here" size="sm" onClick={onToggle} aria-expanded />
      </div>
    ) : (
      <button type="button" className="flow-steps__toggle" onClick={onToggle} aria-expanded={open}>
        <Icon name="logs" size={14} />
        <span className="flow-steps__title">{title}</span>
        {count > 0 && <span className="flow-steps__count">{plural(count, "step")}</span>}
        <Icon name={open ? "chevron-up" : "chevron-down"} size={14} className="flow-steps__chevron" />
      </button>
    );

  const Wrapper = variant === "side" ? "aside" : "section";
  return (
    <Wrapper className={cx("flow-steps", `flow-steps--${variant}`, open && "is-open")} aria-label={title}>
      {head}
      {open && (
        <div className="flow-steps__body">
          <FlowHeader flow={flow} screen={screen} target={way.steps.find((s) => s.target)?.step ?? null} />
          {count === 0 ? (
            <p className="flow-steps__note">Steps appear after the next capture.</p>
          ) : (
            <ol className="flow-steps__list">
              {way.steps.map((s) => (
                <StepRow key={s.n} way={s} flow={flow} />
              ))}
            </ol>
          )}
          {count > 0 && !way.found && <p className="flow-steps__note">None of these steps takes this screen's screenshot, so the whole flow is listed.</p>}
          {way.after > 0 && <p className="flow-steps__note">The flow goes on for {plural(way.after, "more step")} after this screen.</p>}
          {ctx.owner && <FlowDeps flow={flow} />}
        </div>
      )}
    </Wrapper>
  );
}

/** The flow: its name and file, a duplicate-target badge, and (owner) View source at the screen's shot. */
function FlowHeader({ flow, screen, target }: { flow: Flow; screen: BoardScreen; target: FlowStep | null }) {
  const ctx = useBoardCtx();
  // The shot's line is a line of the flow file only when the shot is not in a subflow or helper.
  const line = target?.line && (!target.file || target.file === flow.path) ? target.line : null;
  const duplicate = duplicateNote(flow, screen, ctx.flows, (id) => ctx.screens.get(id)?.title ?? id);
  return (
    <div className="flow-steps__flow">
      <span className="flow-steps__name">{flow.name}</span>
      <code className="flow-steps__path" title={flow.path}>
        {flow.path}
      </code>
      {(duplicate || ctx.owner) && (
        <span className="flow-steps__tags">
          {duplicate && (
            <Badge tone="stale" icon="copy" title={duplicate.title}>
              {duplicate.label}
            </Badge>
          )}
          {ctx.owner && (
            <Button size="sm" variant="ghost" icon="code" onClick={() => openCode({ path: flow.path, line, task: flow.proposedBy })} title={line ? `Open ${flow.path} at line ${line}, the screenshot` : `Open ${flow.path}`}>
              View source
            </Button>
          )}
        </span>
      )}
    </div>
  );
}

function StepRow({ way, flow }: { way: WayStep; flow: Flow }) {
  const ctx = useBoardCtx();
  const { step, n, target, link } = way;
  const to = link ? ctx.screens.get(link) : undefined;
  const role = step.kind === "sign-in" && step.role ? (ctx.board.roles?.find((r) => r.id === step.role)?.title || roleTitle(step.role)) : null;
  // Owner: the number opens the step's line (in the subflow or helper it comes from); guests see a plain number.
  const file = step.file ?? flow.path;
  const num =
    ctx.owner && step.line ? (
      <button type="button" className="flow-step__n flow-step__n--code" onClick={() => openCode({ path: file, line: step.line ?? null, task: flow.proposedBy })} title={`Open line ${step.line} of ${file}`} aria-label={`Step ${n}: open line ${step.line} of ${file}`}>
        {n}
      </button>
    ) : (
      <span className="flow-step__n">{n}</span>
    );
  return (
    <li className={cx("flow-step", `flow-step--${step.kind}`, target && "is-target")}>
      {num}
      <Icon name={STEP_ICON[step.kind] ?? "dot"} size={13} className="flow-step__icon" />
      <span className="flow-step__text">
        {role ? (
          <>
            Sign in as <Badge tone="neutral">{role}</Badge>
          </>
        ) : (
          <span className="flow-step__label">{step.label}</span>
        )}
        {target && <span className="flow-step__here">This screen</span>}
        {to && (
          <button type="button" className="flow-step__to" onClick={() => ctx.openViewer(to.id)} title={`Open ${to.title}`}>
            {to.title}
            <Icon name="arrow-up-right" size={11} />
          </button>
        )}
        {ctx.owner && step.file && step.file !== flow.path && <span className="flow-step__file">in {baseName(step.file)}</span>}
      </span>
    </li>
  );
}

/** Owner: the other files the flow runs (subflows, helpers); editing one makes this screen stale too. */
function FlowDeps({ flow }: { flow: Flow }) {
  const deps = flow.deps ?? [];
  if (!deps.length) return null;
  return (
    <div className="flow-steps__deps">
      <span className="flow-steps__k">Also runs</span>
      <ul>
        {deps.map((path) => (
          <li key={path}>
            <button type="button" className="flow-steps__dep" onClick={() => openCode({ path, task: flow.proposedBy })} title={`Open ${path}: editing it makes this screen stale too`}>
              <code>{path}</code>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
