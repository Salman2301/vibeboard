// "Open this element's code": the innermost app component's file at the line it renders, with the component
// chain as the viewer's breadcrumb (web/src/board/components.ts codeTrail). The site goes through the daemon's
// `locate` first (an approximate React 19 line, a path missing its monorepo prefix); without any site the viewer
// searches the checkout for the component's definition; a production build's map says why there is nothing.
import type { ElementMap } from "../../../src/shared/types";
import { codeTarget, codeTrail, mapComponents } from "../board/components";
import { toast } from "../ui";
import { parseSource } from "./source";
import { findCode, openCode } from "./store";

export const PRODUCTION_NOTE = "This shot came from a production build: React keeps no components or sources there. Capture from a dev server to see them.";

/** Open the code of `element` of `map` in the viewer; says why when there is nothing to open. */
export function openElementCode(map: ElementMap, element: number): void {
  const el = map.elements[element];
  if (!el) return;
  const trail = codeTrail(map, element);
  const target = codeTarget(trail, el);
  const site = parseSource(target.site);
  if (site) {
    openCode({ path: site.path, line: site.line, name: target.name, approx: target.approx, locate: true, trail });
    return;
  }
  if (target.name) {
    findCode(target.name, trail);
    return;
  }
  if (mapComponents(map) === "production") toast.info(PRODUCTION_NOTE);
  else toast.info("No React component or source was recorded for this element.");
}
