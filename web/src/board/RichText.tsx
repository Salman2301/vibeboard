// Comment text with mention chips: @screen (fly to it), @screen v2 (open that version), @screen@mobile
// (v2) (that device's shot or version), @task#3.
import { Fragment } from "react";
import { cx } from "../ui";
import { useBoardCtx } from "./context";
import { appDeviceIds, deviceLabel, storedOf } from "./devices";
import { tokenize } from "./model";

export function RichText({ text, className, clamp }: { text: string; className?: string; clamp?: number }) {
  const ctx = useBoardCtx();
  const tokens = tokenize(text);
  return (
    <span className={cx("rich-text", clamp && "rich-text--clamp", className)} style={clamp ? { WebkitLineClamp: clamp } : undefined}>
      {tokens.map((t, i) => {
        if (t.kind === "text") return <Fragment key={i}>{t.text}</Fragment>;
        if (t.kind === "code") return <code key={i} className="rich-text__code">{t.text}</code>;
        if (t.kind === "task") {
          const task = ctx.tasksByNumber.get(t.number);
          if (!task) return <Fragment key={i}>{t.raw}</Fragment>;
          return (
            <button
              key={i}
              type="button"
              className="mention mention--task"
              title={task.title}
              onClick={(e) => {
                e.stopPropagation();
                ctx.openTask(t.number);
              }}
            >
              Thread #{t.number}
            </button>
          );
        }
        const s = ctx.screens.get(t.id);
        if (!s) return <Fragment key={i}>{t.raw}</Fragment>;
        // A device the screen's app does not capture stays text after the screen's chip ("@home" + "@watch v2").
        const app = ctx.apps.get(s.app);
        const device = t.device && app && appDeviceIds(app).includes(t.device) ? t.device : null;
        const stored = device && app ? storedOf(app, device) : "";
        const rest = t.device && !device ? t.raw.slice(t.raw.indexOf("@", 1)) : "";
        const version = rest ? null : t.version;
        const on = device ? ` on ${deviceLabel(device)}` : "";
        return (
          <Fragment key={i}>
            <button
              type="button"
              className="mention"
              title={version ? `Open v${version} of ${s.title}${on}` : stored ? `Open ${s.title}${on}` : `Go to ${s.title}`}
              onClick={(e) => {
                e.stopPropagation();
                if (version || stored) ctx.openViewer(s.id, version, stored);
                else ctx.flyToScreen(s.id, { pulse: true });
              }}
            >
              {s.title}
              {device ? <span className="mention__d"> · {deviceLabel(device)}</span> : null}
              {version ? <b className="mention__v">v{version}</b> : null}
            </button>
            {rest}
          </Fragment>
        );
      })}
    </span>
  );
}
