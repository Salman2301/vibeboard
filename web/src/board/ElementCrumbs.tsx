// The composer's Target: the picked element's path as breadcrumbs (`main › StatCard › div › button "Save"`).
// A crumb retargets the draft to that element and moves the pin to its centre; hovering one outlines its box on the
// shot. Up and Down (keys [ and ]) step to the parent or the first child. The last crumb keeps the component menu
// ("About StatCard · 3 here"): the daemon builds that target from its own copy of the map.
import type { TargetRef } from "../../../src/shared/types";
import { useShortcut } from "../shell/shortcuts";
import { useShotMap } from "../state/maps";
import { Icon, IconButton, Menu, cx, type MenuItem } from "../ui";
import { patchDraft, setCrumbHover } from "./boardStore";
import { componentChoices } from "./components";
import { boxCentre, childStep, crumbLabel, crumbPath, elementLabel, parentStep } from "./elementPick";

export function ElementCrumbs({ slug, target, owner }: { slug: string; target: TargetRef; owner: boolean }) {
  const { map } = useShotMap(slug, target.mapHash);
  const el = map?.elements[target.element] ?? null;
  const up = map ? parentStep(map, target.element) : null;
  const down = map ? childStep(map, target.element) : null;

  const moveTo = (i: number | null) => {
    const next = map && i !== null ? map.elements[i] : null;
    if (!map || !next) return;
    setCrumbHover(null);
    patchDraft({ target: { mapHash: target.mapHash, element: next.i }, ...boxCentre(map, next) });
  };
  useShortcut("[", () => moveTo(up), { description: "Comment target: the parent element", group: "Board", enabled: up !== null });
  useShortcut("]", () => moveTo(down), { description: "Comment target: the first child element", group: "Board", enabled: down !== null });

  if (!map || !el) {
    return (
      <div className="crumbs crumbs--loading">
        <Icon name="code" size={13} />
        <span className="crumbs__wait">The picked element</span>
      </div>
    );
  }

  const { items, cut } = crumbPath(map, target.element);
  const choices = owner ? componentChoices(map, target.element) : [];
  const picked =
    choices.find((c) => c.pick.scope === (target.scope ?? "instance") && (c.pick.component ?? null) === (target.component ?? null) && (c.pick.depth ?? null) === (target.depth ?? null) && (target.component != null || target.depth != null)) ?? null;
  const element = { mapHash: target.mapHash, element: target.element };
  const label = elementLabel(el);
  const menu: MenuItem[] = [
    { id: "element", label: `Just ${label}`, checked: !picked, onSelect: () => patchDraft({ target: element }) },
    { type: "separator", id: "sep" },
    { type: "label", id: "about", label: "About a component" },
    ...choices.map((c, k) => ({
      id: `c${k}`,
      label: c.pick.scope === "type" ? `Every ${c.name}` : c.name,
      hint: `${c.count} here${c.lib ? " · library" : ""}`,
      checked: c === picked,
      onSelect: () => patchDraft({ target: { ...element, ...(c.pick.component !== undefined ? { component: c.pick.component } : { depth: c.pick.depth }), scope: c.pick.scope } }),
    })),
  ];

  return (
    <div className="crumbs" title={el.selector}>
      <ol className="crumbs__path" aria-label="The element the comment is about" onPointerLeave={() => setCrumbHover(null)}>
        {cut && (
          <li className="crumbs__cut" aria-hidden="true">
            …
          </li>
        )}
        {items.map((it, k) => {
          const last = k === items.length - 1;
          const text = crumbLabel(it, last);
          return (
            <li key={it.i} className={cx("crumbs__item", last && "is-current")}>
              {last ? (
                <span className="crumbs__crumb" aria-current="true" onPointerEnter={() => setCrumbHover(it.i)} title={text}>
                  {picked ? `About ${picked.pick.scope === "type" ? `every ${picked.name}` : picked.name} · ${picked.count} here` : text}
                </span>
              ) : (
                <button type="button" className="crumbs__crumb" onClick={() => moveTo(it.i)} onPointerEnter={() => setCrumbHover(it.i)} onFocus={() => setCrumbHover(it.i)} onBlur={() => setCrumbHover(null)} title={`Comment on ${elementLabel(it)}`}>
                  {text}
                </button>
              )}
            </li>
          );
        })}
      </ol>
      <span className="crumbs__actions">
        {choices.length > 0 && (
          <Menu
            label="What the comment is about"
            placement="bottom-end"
            width={260}
            items={menu}
            trigger={(p) => <IconButton {...p} icon="chevrons-up-down" label="Make it about a component" size="sm" />}
          />
        )}
        <IconButton icon="chevron-up" label="Parent element" shortcut="[" size="sm" disabled={up === null} onClick={() => moveTo(up)} />
        <IconButton icon="chevron-down" label="First child element" shortcut="]" size="sm" disabled={down === null} onClick={() => moveTo(down)} />
        <IconButton icon="x" label="Keep the pin, drop the element" size="sm" onClick={() => patchDraft({ target: null })} />
      </span>
    </div>
  );
}
