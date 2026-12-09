// Global dialogs: keyboard shortcuts ("?") and owner unlock (guests / remote viewers).
import { useState, type FormEvent } from "react";
import { api, errorMessage } from "../api";
import { getState } from "../state";
import { Button, Dialog, Kbd, TextField, toast } from "../ui";
import { closeShortcuts, closeUnlock, useShell } from "./shellStore";
import { useShortcutList } from "./shortcuts";

const GROUP_ORDER = ["General", "Navigation", "Board", "Comments", "Viewer", "Editor", "Thread"];

export function ShortcutsDialog() {
  const open = useShell((s) => s.shortcuts);
  const list = useShortcutList();
  const groups = new Map<string, typeof list>();
  for (const s of list) {
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group)!.push(s);
  }
  const ordered = [...groups.entries()].sort((a, b) => {
    const ia = GROUP_ORDER.indexOf(a[0]);
    const ib = GROUP_ORDER.indexOf(b[0]);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return (
    <Dialog open={open} onClose={closeShortcuts} title="Keyboard shortcuts" description="Single keys work anywhere outside a text field." size="lg" icon="keyboard">
      <div className="shortcuts">
        {ordered.map(([group, items]) => (
          <section key={group} className="shortcuts__group">
            <h3 className="shortcuts__title">{group}</h3>
            <dl className="shortcuts__list">
              {items.map((s) => (
                <div key={s.id} className="shortcuts__row">
                  <dt>{s.description}</dt>
                  <dd>
                    <Kbd keys={s.keys} />
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}

export function OwnerUnlockDialog() {
  const open = useShell((s) => s.unlock);
  const [passcode, setPasscode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!passcode) return;
    setBusy(true);
    setError(null);
    try {
      await api.unlockOwner(passcode);
      setPasscode("");
      closeUnlock();
      // From the locked screen (no guest link) nothing is loaded yet: start over as the owner.
      if (getState().viewer?.role === "guest" && getState().viewer?.guestId === null) {
        window.location.reload();
        return;
      }
      toast.success("Owner mode unlocked", "You can approve comments, send to T3 and apply tries from this browser.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={() => {
        setError(null);
        closeUnlock();
      }}
      title="Unlock owner mode"
      description="Enter the owner passcode set in Settings → Sharing. Too many wrong tries lock this address out for a few minutes."
      size="sm"
      icon="unlock"
      dismissible={!busy}
    >
      <form className="unlock-form" onSubmit={onSubmit}>
        <TextField
          label="Passcode"
          type="password"
          autoComplete="current-password"
          value={passcode}
          onChange={(e) => setPasscode(e.target.value)}
          error={error}
          data-autofocus
          icon="lock"
          size="lg"
        />
        <div className="unlock-form__actions">
          <Button variant="ghost" onClick={closeUnlock} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" loading={busy} disabled={!passcode}>
            Unlock
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
