// The design icon set as a searchable grid (src/shared/design-icons.ts): the Assets panel's Icons section (click
// inserts, drag drops onto the canvas) and the inspector's icon picker share it.
import { useMemo, useState, type DragEvent } from "react";
import { DESIGN_ICONS, DESIGN_ICON_NAMES } from "../../../../src/shared/design-icons";
import { cx } from "../../ui";

/** The inner markup of a design icon (trusted constant data). */
export const iconMarkup = (name: string): string => (DESIGN_ICONS as Record<string, string>)[name] ?? "";

export function DesignIcon({ name, size = 20, strokeWidth = 1.75 }: { name: string; size?: number; strokeWidth?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" dangerouslySetInnerHTML={{ __html: iconMarkup(name) }} />;
}

export function IconGrid({ onPick, onDragStart, compact, query: outerQuery }: { onPick: (name: string) => void; onDragStart?: (name: string, e: DragEvent) => void; compact?: boolean; query?: string }) {
  const [own, setOwn] = useState("");
  const query = (outerQuery ?? own).trim().toLowerCase();
  const names = useMemo(() => (query ? DESIGN_ICON_NAMES.filter((n) => n.includes(query) || n.replace(/-/g, " ").includes(query)) : DESIGN_ICON_NAMES), [query]);
  return (
    <div className={cx("dzp-icons", compact && "dzp-icons--compact")}>
      {outerQuery === undefined && (
        <input className="dzp-search" type="search" placeholder="Search icons" aria-label="Search icons" value={own} onChange={(e) => setOwn(e.target.value)} autoFocus={compact} />
      )}
      {names.length ? (
        <div className="dzp-icons__grid" role="list">
          {names.map((n) => (
            <button
              key={n}
              type="button"
              role="listitem"
              className="dzp-icons__item"
              title={n}
              aria-label={n}
              draggable={!!onDragStart}
              onDragStart={onDragStart ? (e) => onDragStart(n, e) : undefined}
              onClick={() => onPick(n)}
            >
              <DesignIcon name={n} />
            </button>
          ))}
        </div>
      ) : (
        <p className="dzp-note">No icon matches “{query}”.</p>
      )}
    </div>
  );
}
