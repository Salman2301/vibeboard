// A scaled, static preview of library HTML (a UI kit piece or a whole template) for the Assets panel. The parsed,
// sanitized nodes are written back with nodeToHtml and shown under the same CSS reset the canvas uses, so the
// thumbnail is what gets inserted. Fonts (Inter, Roboto) load once.
import { memo, useMemo } from "react";
import type { DesignNode } from "../../../../src/shared/design";
import { designResetCss, googleFontsHref, nodeToHtml } from "../../../../src/shared/design-html";

let injected = false;
function ensureStyles(): void {
  if (injected || typeof document === "undefined") return;
  injected = true;
  const style = document.createElement("style");
  style.id = "dzl-preview-reset";
  style.textContent = `${designResetCss(".dzl-pv")}\n.dzl-pv { color: #000; text-align: left; }`;
  document.head.appendChild(style);
  const href = googleFontsHref(["Inter", "Roboto"]);
  if (href && !document.querySelector(`link[data-dzl-fonts]`)) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.dataset.dzlFonts = "";
    document.head.appendChild(link);
  }
}

const htmlCache = new WeakMap<DesignNode[], string>();
function htmlOf(nodes: DesignNode[]): string {
  let h = htmlCache.get(nodes);
  if (h === undefined) {
    h = nodes.map((n) => nodeToHtml(n, { pretty: false })).join("");
    htmlCache.set(nodes, h);
  }
  return h;
}

/** The nodes drawn at `width`×`height` design px, scaled to fit `boxW`×`boxH` (never above 1:1 unless `grow`). */
export const LibraryPreview = memo(function LibraryPreview({ nodes, width, height, boxW, boxH, grow }: { nodes: DesignNode[]; width: number; height: number; boxW: number; boxH: number; grow?: boolean }) {
  ensureStyles();
  const html = useMemo(() => htmlOf(nodes), [nodes]);
  const scale = Math.min(boxW / width, boxH / height, grow ? Infinity : 1);
  return (
    <div className="dzl-frame" style={{ width: Math.round(width * scale), height: Math.round(height * scale) }} aria-hidden="true">
      <div className="dzl-pv" style={{ width, height, transform: `scale(${scale})`, transformOrigin: "0 0" }} dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
});
