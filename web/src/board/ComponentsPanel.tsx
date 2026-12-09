// The inspector's Components tab (owner only): the React component tree that renders the screen, from the shot's
// element map (web/src/board/components.ts). The picked element's chain is expanded and marked; each component
// shows where it renders its JSX (a click opens it in the code viewer, with its owners as the breadcrumb), how many
// elements of the shot it covers, and "library" when its code is under node_modules. Selecting a component outlines
// its elements on the shot (that instance, or every instance of its type), and "Comment on this component" starts
// a pin whose target the daemon builds from its own copy of the map. Older maps without a component table show the
// element's chain by name; production builds say they have nothing.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ElementMap, MapElement } from "../../../src/shared/types";
import { Button, Icon, Segmented, cx } from "../ui";
import { PRODUCTION_NOTE } from "../code/open";
import { parseSource } from "../code/source";
import { findCode, openCode } from "../code/store";
import { chainOf, componentTree, elementsByNames, elementsOf, elementsOfType, instancesOfType, mapComponents, ownersOf, siteFile, type ComponentNode, type Crumb } from "./components";

/** A comment draft's component pick: an instance of the table, else a depth in the element's names (older maps). */
export interface ComponentPick {
  component?: number;
  depth?: number;
  scope: "instance" | "type";
}

export interface ComponentsPanelProps {
  map: ElementMap;
  /** The element picked on the shot (its chain is marked and expanded). */
  element: number | null;
  /** Outline these elements on the shot; null clears. */
  onHighlight: (elements: number[] | null) => void;
  /** "Comment on this component": a pin on `el` about the picked component; null when the shot can't take a pin. */
  onComment: ((el: MapElement, pick: ComponentPick) => void) | null;
}

/** Instances the tree renders at most when expanded all at once (a big list is searched instead). */
const MAX_VISIBLE = 600;

export function ComponentsPanel({ map, element, onHighlight, onComment }: ComponentsPanelProps) {
  const kind = mapComponents(map);
  if (kind === "production") return <p className="el-insp__empty">{PRODUCTION_NOTE}</p>;
  if (kind === "none") return <p className="el-insp__empty">No React components were recorded for this screenshot (not a React app, or the capture ran before components were recorded).</p>;
  if (kind === "names") return <NamesOnly map={map} element={element} onHighlight={onHighlight} onComment={onComment} />;
  return <Tree map={map} element={element} onHighlight={onHighlight} onComment={onComment} />;
}

// ---------------------------------------------------------------- the tree (maps with a component table)

function Tree({ map, element, onHighlight, onComment }: ComponentsPanelProps) {
  const roots = useMemo(() => componentTree(map), [map]);
  const table = map.components ?? [];
  const chain = useMemo(() => (element === null ? [] : chainOf(map, element, "p")), [map, element]);
  const owners = useMemo(() => new Set(element === null ? [] : chainOf(map, element, "c")), [map, element]);
  const [open, setOpen] = useState<Set<number>>(() => new Set(chain));
  const [selected, setSelected] = useState<number | null>(chain[0] ?? null);
  const [scope, setScope] = useState<"instance" | "type">("instance");
  const [query, setQuery] = useState("");

  // A newly picked element: its chain opens and its innermost component is selected.
  useEffect(() => {
    if (!chain.length) return;
    setOpen((o) => new Set([...o, ...chain]));
    setSelected(chain[0]);
  }, [chain]);

  const highlighted = useMemo(() => (selected === null ? null : scope === "type" ? elementsOfType(map, selected) : elementsOf(map, selected)), [map, selected, scope]);
  useEffect(() => {
    onHighlight(highlighted);
  }, [highlighted, onHighlight]);
  useEffect(() => () => onHighlight(null), [onHighlight]);

  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => (needle ? table.flatMap((c, i) => (c.name.toLowerCase().includes(needle) ? [i] : [])).slice(0, 200) : []), [table, needle]);
  const sel = selected !== null ? table[selected] : null;
  const types = selected !== null ? instancesOfType(map, selected).length : 0;
  const firstEl = highlighted?.length ? (map.elements[highlighted[0]] ?? null) : null;
  // The element a comment about the component is pinned on: the picked one when it belongs to it, else its first.
  const pinEl = element !== null && highlighted?.includes(element) ? map.elements[element] : firstEl;

  let shown = 0;
  const row = (n: ComponentNode, depth: number): ReactNode => {
    if (shown++ > MAX_VISIBLE) return null;
    const isOpen = open.has(n.instance);
    const toggle = () =>
      setOpen((o) => {
        const next = new Set(o);
        if (next.has(n.instance)) next.delete(n.instance);
        else next.add(n.instance);
        return next;
      });
    return (
      <li key={n.instance}>
        <div className={cx("cmp-row", selected === n.instance && "is-selected", owners.has(n.instance) && "is-chain", n.lib && "is-lib")} style={{ paddingLeft: 4 + depth * 12 }}>
          {n.children.length > 0 ? (
            <button type="button" className="cmp-row__twist" aria-label={isOpen ? `Collapse ${n.name}` : `Expand ${n.name}`} aria-expanded={isOpen} onClick={toggle}>
              <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={11} />
            </button>
          ) : (
            <span className="cmp-row__twist" />
          )}
          <button type="button" className="cmp-row__name" onClick={() => setSelected(selected === n.instance ? null : n.instance)} title={n.at ?? "No source recorded"}>
            {n.env ? <span className="cmp-row__env">{n.env}</span> : null}
            {n.name}
          </button>
          <span className="cmp-row__count" title={`${n.elements.length} element${n.elements.length === 1 ? "" : "s"} of the shot inside it`}>
            {n.elements.length}
          </span>
        </div>
        {isOpen && n.children.length > 0 && <ul className="cmp-tree">{n.children.map((c) => row(c, depth + 1))}</ul>}
      </li>
    );
  };

  return (
    <div className="comps">
      <input className="comps__search" type="search" placeholder="Find a component" aria-label="Find a component" value={query} onChange={(e) => setQuery(e.target.value)} />
      {needle ? (
        matches.length === 0 ? (
          <p className="el-insp__note">No component named like “{query}”.</p>
        ) : (
          <ul className="cmp-tree">
            {matches.map((i) => (
              <li key={i}>
                <div className={cx("cmp-row", selected === i && "is-selected", table[i].lib && "is-lib")}>
                  <span className="cmp-row__twist" />
                  <button type="button" className="cmp-row__name" onClick={() => setSelected(i)} title={table[i].at ?? "No source recorded"}>
                    {table[i].name}
                  </button>
                  <span className="cmp-row__count">{table[i].owner !== null ? `in ${table[table[i].owner!]?.name ?? "?"}` : ""}</span>
                </div>
              </li>
            ))}
          </ul>
        )
      ) : (
        <ul className="cmp-tree cmp-tree--root" aria-label="Component tree">
          {roots.map((r) => row(r, 0))}
        </ul>
      )}
      {shown > MAX_VISIBLE && <p className="el-insp__note">The tree is long: search for a component to see the rest.</p>}

      {sel && selected !== null && (
        <section className="cmp-sel" aria-label={`Component ${sel.name}`}>
          <div className="cmp-sel__head">
            <b>{sel.name}</b>
            {sel.lib && <span className="el-insp__note">library</span>}
            <span className="el-insp__note">{highlighted?.length ?? 0} outlined</span>
          </div>
          {types > 1 && (
            <Segmented
              label="Outline"
              size="sm"
              value={scope}
              onChange={setScope}
              items={[
                { id: "instance", label: "This one" },
                { id: "type", label: `Every ${sel.name} (${types})` },
              ]}
            />
          )}
          <Site label="Renders in" site={sel.at} approx={!!sel.approx} name={sel.name} trail={trailOf(map, selected)} />
          {sel.usedAt && <Site label="Used in" site={sel.usedAt} approx={!!sel.approx} name={sel.owner !== null ? (table[sel.owner]?.name ?? null) : null} trail={sel.owner !== null ? trailOf(map, sel.owner) : []} />}
          {!sel.at && !sel.lib && (
            <Button size="sm" variant="ghost" icon="search" onClick={() => findCode(sel.name, trailOf(map, selected))}>
              Find where {sel.name} is defined
            </Button>
          )}
          {onComment && pinEl && (
            <Button size="sm" variant="primary" icon="comment" onClick={() => onComment(pinEl, { component: selected, scope })}>
              Comment on {scope === "type" ? `every ${sel.name}` : "this component"}
            </Button>
          )}
        </section>
      )}
    </div>
  );
}

/** The breadcrumb for an instance: its owners, outermost first, ending with it. */
function trailOf(map: ElementMap, instance: number): Crumb[] {
  const table = map.components ?? [];
  return ownersOf(map, instance)
    .map((i) => ({ name: table[i].name, site: table[i].at ?? table[i].usedAt ?? null, approx: !!table[i].approx, lib: !!table[i].lib, instance: i }))
    .reverse();
}

/** A site with a link into the code viewer (refined by the daemon: an approximate line, the definition). */
function Site({ label, site, approx, name, trail }: { label: string; site: string | null; approx: boolean; name: string | null; trail: Crumb[] }) {
  if (!site) return null;
  const parsed = parseSource(site);
  return (
    <div className="el-insp__sec">
      <span className="el-insp__k">{label}</span>
      <div className="el-insp__v">
        {parsed ? (
          <button type="button" className="cmp-site" title={`Open ${siteFile(site)} in the code viewer`} onClick={() => openCode({ path: parsed.path, line: parsed.line, name, approx, locate: true, trail })}>
            <code>
              {approx ? "≈ " : ""}
              {site}
            </code>
          </button>
        ) : (
          <code>{site}</code>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- older maps: names only

function NamesOnly({ map, element, onHighlight, onComment }: ComponentsPanelProps) {
  const el = element !== null ? (map.elements[element] ?? null) : null;
  const [depth, setDepth] = useState<number | null>(null);
  useEffect(() => setDepth(null), [element]);
  const highlighted = useMemo(() => (el && depth !== null ? elementsByNames(map, el.i, depth) : null), [map, el, depth]);
  useEffect(() => {
    onHighlight(highlighted);
  }, [highlighted, onHighlight]);
  useEffect(() => () => onHighlight(null), [onHighlight]);
  if (!el) return <p className="el-insp__empty">Pick an element on the screenshot to see the components that render it.</p>;
  if (!el.component.length) return <p className="el-insp__empty">No React component was recorded for this element.</p>;
  return (
    <div className="comps">
      <p className="el-insp__note">This shot's map has component names only (captured before vibeboard recorded the full tree): recapture to see every component and its source.</p>
      <ul className="cmp-tree" aria-label="Components, outermost first">
        {[...el.component.entries()].reverse().map(([d, name]) => (
          <li key={d}>
            <div className={cx("cmp-row", depth === d && "is-selected", "is-chain")}>
              <span className="cmp-row__twist" />
              <button type="button" className="cmp-row__name" onClick={() => setDepth(depth === d ? null : d)}>
                {name}
              </button>
              <span className="cmp-row__count">{elementsByNames(map, el.i, d).length}</span>
            </div>
          </li>
        ))}
      </ul>
      {depth !== null && (
        <section className="cmp-sel">
          {depth === 0 && el.source && <Site label="Renders in" site={el.source} approx name={el.component[0]} trail={[]} />}
          {(depth > 0 || !el.source) && (
            <Button size="sm" variant="ghost" icon="search" onClick={() => findCode(el.component[depth])}>
              Find where {el.component[depth]} is defined
            </Button>
          )}
          {onComment && (
            <Button size="sm" variant="primary" icon="comment" onClick={() => onComment(el, { depth, scope: "instance" })}>
              Comment on {el.component[depth]}
            </Button>
          )}
        </section>
      )}
    </div>
  );
}
