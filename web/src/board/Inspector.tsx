// The version viewer's inspector: what the capture recorded about the element picked on a screenshot
// (tag, role and name, selector, React component chain, approximate source, computed styles, text), with
// copy buttons, "Comment on this element" and (owner) "Hide in captures", "Code" (its component's file in the code
// viewer) and the Components tab (the screen's component tree: ComponentsPanel.tsx). Everything shown is map data
// rendered as text: captured HTML is never rendered. Guests' maps come without components, source and styles.
import { Fragment, useState } from "react";
import type { ElementMap, MapElement } from "../../../src/shared/types";
import { Button, CopyButton, Icon, IconButton, Segmented, Spinner } from "../ui";
import { ancestors, elementLabel, hideTarget } from "./elementPick";
import { mapComponents } from "./components";
import { ComponentsPanel, type ComponentPick } from "./ComponentsPanel";
import { PRODUCTION_NOTE } from "../code/open";
import "./elements.css";

const COLOR = /^(#|rgba?\(|hsla?\(|color\()/;

export interface InspectorProps {
  map: ElementMap | null;
  loading: boolean;
  error: string | null;
  /** Index of the picked element; null until one is picked. */
  element: number | null;
  /** Pick another element (its parent). */
  onSelect: (element: number) => void;
  onClose: () => void;
  /** "Comment on this element" (with `pick`: on one of its components, from the Components tab); null when this shot can't take a pin (`commentHint` says why). */
  onComment: ((el: MapElement, pick?: ComponentPick) => void) | null;
  /** Owner: outline these elements on the shot (a component's, from the Components tab); null clears. */
  onHighlight?: ((elements: number[] | null) => void) | null;
  commentHint?: string | null;
  /** "Hide in captures" with the element's CSS form (or its nearest ancestor's); null when it isn't offered (guests, time travel). */
  onHide?: ((selector: string, el: MapElement) => void) | null;
  /** Owner: open the element's code (its innermost component's file) in the code viewer; null for guests. */
  onCode?: ((map: ElementMap, element: number) => void) | null;
  /** The map is a guest's: no components, source or styles to show. */
  guest?: boolean;
  /** The tab it opens on (the screen menu's Components opens on "components"). */
  initialTab?: "element" | "components";
}

export function Inspector({ map, loading, error, element, onSelect, onClose, onComment, commentHint, onHide, onCode, onHighlight, guest, initialTab = "element" }: InspectorProps) {
  const [tab, setTab] = useState<"element" | "components">(initialTab);
  const components = !guest && !!onHighlight && !!map;
  const el = map && element !== null ? (map.elements[element] ?? null) : null;
  const hide = map && el && onHide ? hideTarget(map, el.i) : null;
  const parent = map && el ? (ancestors(map, el.i)[0] ?? null) : null;
  const styles = map && el && el.style !== null ? Object.entries(map.styles[el.style] ?? {}) : [];
  const [x, y, w, h] = el?.box ?? [0, 0, 0, 0];

  let body;
  if (!map) {
    body = loading ? (
      <p className="el-insp__empty">
        <Spinner size={16} /> Loading the element map…
      </p>
    ) : (
      <p className="el-insp__empty">{error ?? "This screenshot has no element map."}</p>
    );
  } else if (!el) {
    body = <p className="el-insp__empty">Click an element on the screenshot to see its selector, component, source and styles.</p>;
  } else {
    body = (
      <>
        <section className="el-insp__sec" aria-label="Element">
          <div className="el-insp__tag">
            <code>&lt;{el.tag}&gt;</code>
            {el.role && <span className="el-insp__note">role {el.role}</span>}
            {el.testId && <span className="el-insp__note">test id {el.testId}</span>}
          </div>
          {el.name && <div className="el-insp__name">{el.name}</div>}
          <span className="el-insp__note">
            {Math.round(w)} × {Math.round(h)} px at {Math.round(x)}, {Math.round(y)}
          </span>
        </section>

        <section className="el-insp__sec">
          <span className="el-insp__k">Selector</span>
          <div className="el-insp__v">
            <code>{el.selector}</code>
            <CopyButton text={el.selector} label="Copy selector" />
          </div>
        </section>

        {el.component.length > 0 && (
          <section className="el-insp__sec">
            <span className="el-insp__k">React components</span>
            <ol className="el-insp__chain" aria-label="Component chain, innermost first">
              {el.component.map((c, i) => (
                <li key={`${c}${i}`}>{c}</li>
              ))}
            </ol>
          </section>
        )}

        {el.source && (
          <section className="el-insp__sec">
            <span className="el-insp__k">Source</span>
            <div className="el-insp__v">
              <code>{el.source}</code>
              <CopyButton text={el.source} label="Copy source path" />
            </div>
            <span className="el-insp__note">Approximate: where the component renders it, from a dev build.</span>
          </section>
        )}

        {styles.length > 0 && (
          <section className="el-insp__sec">
            <span className="el-insp__k">Styles</span>
            <dl className="el-insp__styles">
              {styles.map(([k, v]) => (
                <Fragment key={k}>
                  <dt>{k}</dt>
                  <dd>
                    {COLOR.test(v) && <span className="el-insp__swatch" style={{ backgroundColor: v }} aria-hidden="true" />}
                    {v}
                  </dd>
                </Fragment>
              ))}
            </dl>
          </section>
        )}

        {el.text && el.text !== el.name && (
          <section className="el-insp__sec">
            <span className="el-insp__k">Text</span>
            <p className="el-insp__text">{el.text}</p>
          </section>
        )}

        {guest && <span className="el-insp__note">Components, source and styles are shown to the project's owner only.</span>}
        {!guest && map && mapComponents(map) === "production" && <span className="el-insp__note">{PRODUCTION_NOTE}</span>}

        {parent && (
          <section className="el-insp__sec">
            <span className="el-insp__k">Inside</span>
            <div className="el-insp__nav">
              <Button size="sm" variant="ghost" icon="arrow-up-right" onClick={() => onSelect(parent.i)} title="Select the parent element">
                {elementLabel(parent, 30)}
              </Button>
            </div>
          </section>
        )}
      </>
    );
  }

  return (
    <aside className="el-insp" aria-label="Element inspector">
      <div className="el-insp__head">
        <Icon name="code" size={15} />
        <h3 className="el-insp__title">{el ? elementLabel(el, 36) : "Inspect"}</h3>
        <IconButton icon="x" label="Close the inspector" size="sm" onClick={onClose} />
      </div>
      {components && (
        <Segmented
          label="Inspector"
          size="sm"
          value={tab}
          onChange={setTab}
          className="el-insp__tabs"
          items={[
            { id: "element", label: "Element" },
            { id: "components", label: "Components" },
          ]}
        />
      )}
      <div className="el-insp__body">{components && tab === "components" && map && onHighlight ? <ComponentsPanel map={map} element={element} onHighlight={onHighlight} onComment={onComment} /> : body}</div>
      {el && tab === "element" && (onComment || commentHint || onHide || onCode) && (
        <div className="el-insp__foot">
          {onCode && map && (
            <Button variant="secondary" size="sm" icon="code" onClick={() => onCode(map, el.i)} title="Open the file of the component that renders it (or Alt-click an element)">
              Code
            </Button>
          )}
          {onComment ? (
            <Button variant="primary" size="sm" icon="comment" onClick={() => onComment(el)}>
              Comment on this element
            </Button>
          ) : (
            commentHint && <span className="el-insp__note">{commentHint}</span>
          )}
          {onHide && (
            <Button
              variant="ghost"
              size="sm"
              icon="eye-off"
              disabled={!hide}
              onClick={() => hide && onHide(hide.selector, hide.element)}
              title={hide ? `Leave ${hide.selector} out of this machine's captures${hide.element !== el ? ` (${elementLabel(hide.element, 30)}, around it)` : ""}` : "CSS can't name this element or a small container around it"}
            >
              Hide in captures
            </Button>
          )}
        </div>
      )}
    </aside>
  );
}
