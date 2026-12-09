// The Design tab (docs/plans/design-system-and-menus.md, UI): the app's design system as the daemon found it (tokens
// by group, the shared components, where it came from) with the screens that use each, and, on top, what changed
// since the screens' shots: the files, the screens they reach (checkboxes) and Recapture for those, the selected or
// every screen. Recapture is the board's capture by screen; new shots arrive as new versions. Owner only.
import { useEffect, useMemo, useState } from "react";
import type { DesignComponent, DesignSystem, DesignToken, DesignTokenGroup } from "../../../src/shared/types";
import { openCode } from "../code/store";
import { Button, Callout, Checkbox, EmptyState, ErrorState, Icon, SkeletonText, Tooltip, cx, plural } from "../ui";
import { useBoardCtx } from "./context";
import { useDesignSystem } from "./itemsStore";
import "./design.css";

const GROUPS: { id: DesignTokenGroup; title: string }[] = [
  { id: "color", title: "Colours" },
  { id: "type", title: "Type" },
  { id: "spacing", title: "Spacing" },
  { id: "radius", title: "Radius" },
  { id: "shadow", title: "Shadows" },
  { id: "other", title: "Other" },
];

export function DesignPanel() {
  const ctx = useBoardCtx();
  const { data, error, loading, reload } = useDesignSystem(ctx.slug, ctx.owner);
  return (
    <div className="side-panel side-design">
      <div className="side-panel__head">
        <div>
          <div className="side-panel__title">Design system</div>
          <div className="side-panel__sub">{data ? sourceLine(data) : "Tokens and shared components of the app, and the screens using them"}</div>
        </div>
        <Button size="sm" variant="ghost" icon="refresh" loading={loading} onClick={reload} title="Read the design system again">
          Refresh
        </Button>
      </div>
      <div className="side-panel__list">
        {!data && loading ? (
          <div className="side-panel__pad">
            <SkeletonText lines={6} />
          </div>
        ) : !data && error ? (
          <ErrorState title="Couldn't read the design system" error={error} onRetry={reload} />
        ) : data && data.source === "none" ? (
          <EmptyState icon="layers" title="No design system found">
            vibeboard looks for token files, Tailwind configs, CSS custom properties, a shared components folder and Storybook. Name yours in vibeboard.config.json:{" "}
            <span className="mono">{'"designSystem": { "tokens": ["src/styles/tokens.css"], "components": ["src/ui/**"] }'}</span>
          </EmptyState>
        ) : (
          data && <DesignBody ds={data} />
        )}
      </div>
    </div>
  );
}

function sourceLine(ds: DesignSystem): string {
  if (ds.source === "none") return "Nothing found yet";
  const parts = [plural(ds.tokens.length, "token"), plural(ds.components.length, "component")];
  if (ds.storybook) parts.push(`Storybook (${plural(ds.storybook.stories, "story", "stories")})`);
  return `${ds.source === "config" ? "From vibeboard.config.json" : "Detected"} · ${parts.join(" · ")}${ds.truncated ? " · partial" : ""}`;
}

function DesignBody({ ds }: { ds: DesignSystem }) {
  const groups = useMemo(() => GROUPS.map((g) => ({ ...g, tokens: ds.tokens.filter((t) => t.group === g.id) })).filter((g) => g.tokens.length), [ds.tokens]);
  return (
    <div className="design">
      {ds.changes.screens.length > 0 && <Changes ds={ds} />}
      {groups.map((g) => (
        <section key={g.id} className="design__section">
          <h3 className="design__h">
            {g.title} <span className="design__n">{g.tokens.length}</span>
          </h3>
          <ul className={cx("design__tokens", `design__tokens--${g.id}`)}>
            {g.tokens.map((t) => (
              <TokenRow key={`${t.file}:${t.name}`} token={t} />
            ))}
          </ul>
        </section>
      ))}
      {ds.components.length > 0 && (
        <section className="design__section">
          <h3 className="design__h">
            Components <span className="design__n">{ds.components.length}</span>
          </h3>
          <ul className="design__comps">
            {ds.components.map((c) => (
              <ComponentRow key={c.file} component={c} />
            ))}
          </ul>
        </section>
      )}
      <section className="design__section">
        <h3 className="design__h">Files</h3>
        <ul className="design__files">
          {ds.files
            .filter((f) => f.kind !== "components")
            .slice(0, 40)
            .map((f) => (
              <li key={f.path}>
                <button type="button" className="design__file mono" onClick={() => openCode({ path: f.path })} title="Open in the code viewer">
                  {f.path}
                </button>
                <span className="design__kind">{f.kind}</span>
              </li>
            ))}
        </ul>
      </section>
    </div>
  );
}

/** What changed since the screens' shots, and Recapture for those screens, the selected ones or every screen. */
function Changes({ ds }: { ds: DesignSystem }) {
  const ctx = useBoardCtx();
  const screens = ds.changes.screens;
  const [picked, setPicked] = useState<Set<string>>(() => new Set(screens));
  // A new list (after a refresh or a recapture) starts with all of it picked.
  const key = screens.join("\n");
  useEffect(() => setPicked(new Set(key ? key.split("\n") : [])), [key]);
  const toggle = (id: string) => setPicked((p) => (p.has(id) ? new Set([...p].filter((x) => x !== id)) : new Set([...p, id])));
  const title = (id: string) => ctx.screens.get(id)?.title ?? id;
  return (
    <Callout tone="warning" title={`The design system changed: ${plural(screens.length, "screen")} may look different`} className="design__changes">
      <ul className="design__changed-files">
        {ds.changes.files.map((f) => (
          <li key={f.path}>
            <button type="button" className="design__file mono" onClick={() => openCode({ path: f.path })} title="Open in the code viewer">
              {f.path}
            </button>
            <span className="design__kind" title={f.precision === "component" ? "Screens whose element maps use this component" : "Every screen of the apps this file feeds"}>
              {plural(f.screens.length, "screen")}
              {f.precision === "app" ? " · app-wide" : ""}
            </span>
          </li>
        ))}
      </ul>
      <ul className="design__screens">
        {screens.map((id) => (
          <li key={id}>
            <Checkbox checked={picked.has(id)} onChange={() => toggle(id)} label={title(id)} />
            <button type="button" className="design__fly" onClick={() => ctx.flyToScreen(id, { pulse: true })} aria-label={`Show ${title(id)} on the board`}>
              <Icon name="arrow-right" size={12} />
            </button>
          </li>
        ))}
      </ul>
      {ctx.canCapture ? (
        <div className="design__actions">
          <Button size="sm" variant="primary" icon="refresh" disabled={picked.size === 0} onClick={() => ctx.recapture({ screenIds: [...picked] })}>
            Recapture {picked.size === screens.length ? plural(screens.length, "screen") : `${picked.size} selected`}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => ctx.recapture({})}>
            Recapture all screens
          </Button>
        </div>
      ) : (
        <p className="design__note">Captures can't run from this page.</p>
      )}
    </Callout>
  );
}

function TokenRow({ token }: { token: DesignToken }) {
  const swatch = token.group === "color" ? cssColor(token.value) : null;
  return (
    <li className="design__token">
      {token.group === "color" && <span className="design__swatch" style={swatch ? { background: swatch } : undefined} aria-hidden="true" />}
      {token.group === "spacing" && <span className="design__bar" style={{ width: barWidth(token.value) }} aria-hidden="true" />}
      <span className="design__name mono" title={`${token.file}:${token.line}`}>
        {token.name}
      </span>
      <button type="button" className="design__value mono" onClick={() => openCode({ path: token.file, line: token.line })} title={`${token.file}:${token.line}`}>
        {token.value}
      </button>
      <Usage screens={token.screens} />
    </li>
  );
}

function ComponentRow({ component: c }: { component: DesignComponent }) {
  return (
    <li className="design__comp">
      <button type="button" className="design__comp-name" onClick={() => openCode({ path: c.file, name: c.name, locate: true })} title={c.file}>
        {c.name}
      </button>
      {c.story && <span className="design__kind">story</span>}
      <span className="design__file-sub mono">{c.file}</span>
      <Usage screens={c.screens} />
    </li>
  );
}

function Usage({ screens }: { screens: string[] | null }) {
  const ctx = useBoardCtx();
  if (screens === null) return null;
  if (screens.length === 0) return <span className="design__use is-none">unused</span>;
  const titles = screens.map((id) => ctx.screens.get(id)?.title ?? id);
  return (
    <Tooltip label={titles.slice(0, 12).join(", ") + (titles.length > 12 ? `, and ${titles.length - 12} more` : "")} placement="left">
      <button type="button" className="design__use" onClick={() => ctx.flyToScreen(screens[0], { pulse: true })}>
        {plural(screens.length, "screen")}
      </button>
    </Tooltip>
  );
}

/** A token value the browser can paint as a colour (shadcn's bare "222 47% 11%" as hsl); null otherwise. */
function cssColor(value: string): string | null {
  const v = value.trim();
  if (/^var\(/.test(v)) return v.startsWith("var(--") ? v : null;
  if (/^-?[\d.]+(deg)?\s+[\d.]+%\s+[\d.]+%/.test(v)) return `hsl(${v})`;
  return typeof CSS !== "undefined" && CSS.supports?.("color", v) ? v : null;
}

/** A spacing bar's width: the value in px, capped (rem × 16). */
function barWidth(value: string): number {
  const m = /^(-?\d*\.?\d+)(px|rem|em)?$/.exec(value.trim());
  const n = m ? Number(m[1]) * (m[2] === "rem" || m[2] === "em" ? 16 : 1) : 0;
  return Math.max(2, Math.min(96, n));
}
