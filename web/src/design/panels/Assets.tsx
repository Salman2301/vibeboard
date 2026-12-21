// The Assets tab of the design page's left panel (docs/plans/design-canvas.md, "Left panel"): screen templates, the UI
// kit (Common, Web, iOS, Android), the project's own design system (colour tokens fill the selection, type and radius
// tokens apply, components insert a named placeholder), the icon set and image upload. Click inserts into the
// selected frame (or a new one); drag drops at the pointer. One search filters every section.
import { useMemo, useState, type ReactNode } from "react";
import type { DesignNode } from "../../../../src/shared/design";
import { Segmented, Spinner, cx, toast } from "../../ui";
import { pickImage } from "../images";
import { useDesign } from "../store";
import { KIT, KIT_GROUPS, TEMPLATES, kitNodes, templateRoot, type KitGroup, type KitItem, type TemplateItem } from "../library";
import { LibraryPreview } from "../library/Preview";
import { applyColor, applyRadius, applyTypeToken, insertAsset, insertComponent, insertIcon, insertKit, insertTemplate, startAssetDrag, useAssetDrop } from "./assets-insert";
import { Swatch, useProjectColors, useProjectDesign } from "./color";
import { Glyph } from "./fields";
import { IconGrid } from "./IconGrid";

type SectionId = "templates" | "kit" | "project" | "icons" | "images";
const OPEN_KEY = "vibeboard:design:assets-open";

function useOpenSections(): [Set<SectionId>, (id: SectionId) => void] {
  const [open, setOpen] = useState<Set<SectionId>>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(OPEN_KEY) ?? "null") as SectionId[] | null;
      if (Array.isArray(v)) return new Set(v);
    } catch {
      /* default */
    }
    return new Set<SectionId>(["project", "templates", "kit"]);
  });
  const toggle = (id: SectionId) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        localStorage.setItem(OPEN_KEY, JSON.stringify([...next]));
      } catch {
        /* private mode */
      }
      return next;
    });
  return [open, toggle];
}

function Fold({ id, title, count, open, onToggle, children, aside }: { id: SectionId; title: string; count?: number; open: boolean; onToggle: (id: SectionId) => void; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className={cx("dzp-fold", open && "is-open")}>
      <div className="dzp-fold__head">
        <button type="button" className="dzp-fold__toggle" aria-expanded={open} onClick={() => onToggle(id)}>
          <Glyph name="chevron" size={12} className="dzp-fold__caret" />
          <span className="dzp-fold__title">{title}</span>
          {count !== undefined && <span className="dzp-fold__count">{count}</span>}
        </button>
        {aside}
      </div>
      {open && <div className="dzp-fold__body">{children}</div>}
    </section>
  );
}

const matches = (q: string, ...texts: (string | undefined)[]) => !q || texts.some((t) => t?.toLowerCase().includes(q));

export function Assets({ query }: { query: string }) {
  useAssetDrop();
  const q = query.trim().toLowerCase();
  const [open, toggle] = useOpenSections();
  const readOnly = useDesign((s) => s.readOnly);
  const [tplGroup, setTplGroup] = useState<"mobile" | "web">("mobile");
  const [kitGroup, setKitGroup] = useState<KitGroup>("common");
  const templates = TEMPLATES.filter((t) => (q ? matches(q, t.name, t.group, t.platform) : t.group === tplGroup));
  const kit = KIT.filter((k) => (q ? matches(q, k.name, k.group, k.keywords) : k.group === kitGroup));
  const searching = !!q;
  const isOpen = (id: SectionId) => searching || open.has(id);

  if (readOnly) return <p className="dzp-empty">Only the owner can add to the canvas.</p>;

  return (
    <div className="dzp-assets">
      <ProjectSection q={q} open={isOpen("project")} onToggle={toggle} />
      <Fold id="templates" title="Templates" count={searching ? templates.length : undefined} open={isOpen("templates")} onToggle={toggle}>
        {!searching && <Segmented size="sm" label="Template platform" className="dzp-fold__seg" value={tplGroup} onChange={setTplGroup} items={[{ id: "mobile", label: "Mobile" }, { id: "web", label: "Web" }]} />}
        {templates.length ? (
          <div className={cx("dzp-tpl-grid", (searching ? false : tplGroup === "web") && "dzp-tpl-grid--web")}>
            {templates.map((t) => (
              <TemplateTile key={t.id} item={t} />
            ))}
          </div>
        ) : (
          <p className="dzp-note">No template matches.</p>
        )}
      </Fold>
      <Fold id="kit" title="UI kit" count={searching ? kit.length : undefined} open={isOpen("kit")} onToggle={toggle}>
        {!searching && <Segmented size="sm" label="Kit group" className="dzp-fold__seg" value={kitGroup} onChange={setKitGroup} items={KIT_GROUPS.map((g) => ({ id: g.id, label: g.label }))} />}
        {kit.length ? (
          <div className="dzp-kit">
            {kit.map((k) => (
              <KitTile key={k.id} item={k} />
            ))}
          </div>
        ) : (
          <p className="dzp-note">No piece matches.</p>
        )}
      </Fold>
      <Fold id="icons" title="Icons" open={isOpen("icons")} onToggle={toggle}>
        <IconGrid query={q} onPick={(n) => insertIcon(n)} onDragStart={(n, e) => startAssetDrag(e, { kind: "icon", name: n })} />
      </Fold>
      {!searching && (
        <Fold id="images" title="Images" open={isOpen("images")} onToggle={toggle}>
          <button type="button" className="dzp-upload" onClick={pickImage}>
            <Glyph name="plus" />
            <span>Upload an image</span>
          </button>
          <p className="dzp-note">Or drop image files on the canvas, or paste one.</p>
        </Fold>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- tiles

const templateNodes = new Map<string, DesignNode[]>();
function nodesOfTemplate(t: TemplateItem): DesignNode[] {
  let n = templateNodes.get(t.id);
  if (!n) {
    n = [templateRoot(t)];
    templateNodes.set(t.id, n);
  }
  return n;
}

function TemplateTile({ item }: { item: TemplateItem }) {
  const web = item.group === "web";
  const boxW = web ? 196 : 92;
  const boxH = web ? 128 : 200;
  return (
    <button
      type="button"
      className={cx("dzp-tile dzp-tile--tpl", web && "dzp-tile--web")}
      title={`${item.name}: click to add as a new frame, or drag onto the canvas`}
      draggable
      onDragStart={(e) => startAssetDrag(e, { kind: "template", id: item.id })}
      onClick={() => insertTemplate(item)}
    >
      <span className="dzp-tile__thumb">
        <LibraryPreview nodes={nodesOfTemplate(item)} width={item.width} height={web ? Math.min(item.height, 832) : item.height} boxW={boxW} boxH={boxH} />
      </span>
      <span className="dzp-tile__name">{item.name}</span>
    </button>
  );
}

function KitTile({ item }: { item: KitItem }) {
  const nodes = kitNodes(item);
  const wide = item.width > 420;
  return (
    <button
      type="button"
      className={cx("dzp-tile dzp-tile--kit", wide && "dzp-tile--wide")}
      title={`${item.name}: click to add, or drag onto the canvas`}
      draggable
      onDragStart={(e) => startAssetDrag(e, { kind: "kit", id: item.id })}
      onClick={() => {
        if (!insertKit(item).length) toast({ title: "Couldn't add it here", tone: "neutral" });
      }}
    >
      <span className={cx("dzp-tile__thumb", item.group === "ios" && "is-ios", item.group === "android" && "is-android")}>
        <LibraryPreview nodes={nodes} width={item.width} height={item.height} boxW={wide ? 200 : 96} boxH={wide ? 96 : 64} />
      </span>
      <span className="dzp-tile__name">{item.name}</span>
    </button>
  );
}

// ---------------------------------------------------------------- project design system

function ProjectSection({ q, open, onToggle }: { q: string; open: boolean; onToggle: (id: SectionId) => void }) {
  const { data, loading, error, reload } = useProjectDesign();
  const colors = useProjectColors().filter((c) => matches(q, c.name, c.value));
  const hasSelection = useDesign((s) => s.selection.length > 0);
  const tokens = data?.tokens ?? [];
  const type = tokens.filter((t) => t.group === "type" && matches(q, t.name, t.value)).slice(0, 40);
  const radius = tokens.filter((t) => t.group === "radius" && matches(q, t.name, t.value)).slice(0, 20);
  const components = useMemo(() => (data?.components ?? []).filter((c) => matches(q, c.name)).slice(0, 80), [data, q]);
  const empty = !colors.length && !type.length && !radius.length && !components.length;
  const needSel = () => toast({ title: "Select a layer first", body: "Tokens apply to the selection.", tone: "neutral" });
  return (
    <Fold id="project" title="Project" open={open} onToggle={onToggle}>
      {loading && !data ? (
        <div className="dzp-note">
          <Spinner size={12} label="Reading the design system" /> Reading the design system…
        </div>
      ) : error && !data ? (
        <p className="dzp-note">
          Couldn't read the design system.{" "}
          <button type="button" className="dzp-link" onClick={reload}>
            Try again
          </button>
        </p>
      ) : !data || (empty && !q) ? (
        <p className="dzp-note">No design system found in this project yet. Its tokens and components show up here once the board's Design tab finds them.</p>
      ) : empty ? (
        <p className="dzp-note">Nothing in the design system matches.</p>
      ) : (
        <>
          {colors.length > 0 && (
            <>
              <p className="dzp-sub">Colours</p>
              <div className="dzp-swatches">
                {colors.map((c) => (
                  <button key={c.name} type="button" className="dzp-swatches__item" title={`${c.name} · ${c.value}${hasSelection ? "" : " (select a layer to fill it)"}`} onClick={() => (applyColor(c.css) ? undefined : needSel())}>
                    <Swatch color={c.value} size={22} />
                    <span className="dzp-swatches__name">{c.name.replace(/^--/, "")}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          {type.length > 0 && (
            <>
              <p className="dzp-sub">Type</p>
              <div className="dzp-tokens-list">
                {type.map((t) => (
                  <button key={`${t.name}-${t.line}`} type="button" className="dzp-token-row" title={`Apply ${t.name}`} onClick={() => (applyTypeToken(t.value) ? undefined : needSel())}>
                    <span className="dzp-token-row__name">{t.name}</span>
                    <span className="dzp-token-row__value mono">{t.value}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          {radius.length > 0 && (
            <>
              <p className="dzp-sub">Radius</p>
              <div className="dzp-tokens-list">
                {radius.map((t) => (
                  <button key={`${t.name}-${t.line}`} type="button" className="dzp-token-row" title={`Apply ${t.name}`} onClick={() => (applyRadius(t.value) ? undefined : needSel())}>
                    <span className="dzp-token-row__name">{t.name}</span>
                    <span className="dzp-token-row__value mono">{t.value}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          {components.length > 0 && (
            <>
              <p className="dzp-sub">Components</p>
              <div className="dzp-tokens-list">
                {components.map((c) => (
                  <button
                    key={`${c.name}-${c.file}`}
                    type="button"
                    className="dzp-token-row"
                    title={`${c.file}: insert a placeholder Build replaces with ${c.name}`}
                    draggable
                    onDragStart={(e) => startAssetDrag(e, { kind: "component", name: c.name })}
                    onClick={() => insertComponent(c.name)}
                  >
                    <span className="dzp-token-row__icon">
                      <Glyph name="frame" size={13} />
                    </span>
                    <span className="dzp-token-row__name">{c.name}</span>
                    <span className="dzp-token-row__value">{c.file.split("/").pop()}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </Fold>
  );
}

export { insertAsset };
