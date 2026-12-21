// The CSS reset frames render under on the canvas, in Play and in Compare. It is generated from the same rules as the
// HTML export (designResetCss in src/shared/design-html.ts), scoped to .dz-frame, so a frame looks the same here as
// in the exported page. design.css only adds what the editor itself needs (cursors, locked nodes).
import { designResetCss } from "../../../../src/shared/design-html";

let added = false;

/** Puts the frame reset on the page once; later calls do nothing. */
export function ensureFrameReset(): void {
  if (added || typeof document === "undefined") return;
  added = true;
  const style = document.createElement("style");
  style.id = "dz-frame-reset";
  style.textContent = designResetCss(".dz-frame");
  document.head.appendChild(style);
}
