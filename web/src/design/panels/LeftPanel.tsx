// The design page's left panel (docs/plans/design-canvas.md, "Left panel"): Layers (the frame and node tree) and
// Assets (templates, the UI kit, the project's design system, icons, images), with one search field that filters
// the open tab. The tab is remembered.
import { useState } from "react";
import { Tabs } from "../../ui";
import { Assets } from "./Assets";
import { Layers } from "./Layers";
import "./panels.css";

type LeftTab = "layers" | "assets";
const TAB_KEY = "vibeboard:design:left-tab";

export function LeftPanel() {
  const [tab, setTabState] = useState<LeftTab>(() => (localStorage.getItem(TAB_KEY) === "assets" ? "assets" : "layers"));
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const setTab = (t: LeftTab) => {
    setTabState(t);
    try {
      localStorage.setItem(TAB_KEY, t);
    } catch {
      /* private mode */
    }
  };
  const value = tab === "layers" ? filter : query;
  const setValue = tab === "layers" ? setFilter : setQuery;
  return (
    <div className="dzp-left">
      <Tabs
        size="sm"
        label="Left panel"
        className="dzp-tabs"
        value={tab}
        onChange={setTab}
        items={[
          { id: "layers", label: "Layers" },
          { id: "assets", label: "Assets" },
        ]}
      />
      <div className="dzp-left__search">
        <input
          className="dzp-search"
          type="search"
          aria-label={tab === "layers" ? "Filter layers" : "Search assets"}
          placeholder={tab === "layers" ? "Filter layers" : "Search templates, kit, icons"}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setValue("");
              e.currentTarget.blur();
            }
          }}
        />
      </div>
      <div className="dzp-left__body">{tab === "layers" ? <Layers filter={filter} /> : <Assets query={query} />}</div>
    </div>
  );
}
