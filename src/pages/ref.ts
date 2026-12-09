// How a page is addressed in API paths and links: its id, or `<kind>:<slug>` ("explore:main", "work:pr-2035").
// web/src/api/client.ts writes the same form.
import type { PageKind, PageRef } from "../shared/types.ts";

const KINDS: readonly PageKind[] = ["explore", "work"];

/** The `:page` param of /api/p/:project/pages/:page (or ?page=) as a PageRef. */
export function parsePageRef(param: string): PageRef {
  const colon = param.indexOf(":");
  const kind = colon > 0 ? param.slice(0, colon) : "";
  return (KINDS as readonly string[]).includes(kind) ? { kind: kind as PageKind, slug: param.slice(colon + 1) } : param;
}

/** A PageRef as written in API paths and links. */
export function pageRefParam(ref: PageRef): string {
  return typeof ref === "string" ? ref : `${ref.kind}:${ref.slug}`;
}
