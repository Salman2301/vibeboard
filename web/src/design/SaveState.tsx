// The design canvas's save state for the top bar: Saved, Saving…, Offline (retries; click to retry now) or Not saved
// (the daemon refused a frame; the tooltip says why). Read-only viewers see "View only".
import { Tooltip, cx } from "../ui";
import { useDesign } from "./store";
import { retryNow } from "./sync";

export function SaveState() {
  const save = useDesign((s) => s.save);
  const readOnly = useDesign((s) => s.readOnly);
  const status = useDesign((s) => s.status);
  if (status !== "ready") return null;
  if (readOnly) return <span className="dz-save">View only</span>;
  const label = save.state === "saved" ? "Saved" : save.state === "saving" ? "Saving…" : save.state === "offline" ? "Offline" : "Not saved";
  const chip = (
    <button type="button" className={cx("dz-save", `dz-save--${save.state}`)} onClick={save.state === "offline" || save.state === "error" ? retryNow : undefined} aria-live="polite">
      <span className="dz-save__dot" aria-hidden="true" />
      {label}
    </button>
  );
  return save.message ? <Tooltip label={save.message}>{chip}</Tooltip> : chip;
}
