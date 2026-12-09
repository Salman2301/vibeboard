// Setup → Sign-ins: "Allow a fresh test account for sign-up and onboarding flows". One switch, a domain you
// receive mail on, a local part, and when to clean up, with a live preview ("vb+r7k2@example.com"). Each run then
// gets its own address as VB_SIGNUP_EMAIL (never for other flows: they sign in as a role). Saved with the setup.
import { useEffect, useState } from "react";
import type { ProjectSetup, SignUpSetting } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { localenvApi } from "../api/localenv";
import { action } from "../state";
import { Button, Select, Switch, TextField } from "../ui";
import "./localenv.css";

const DEFAULT: SignUpSetting = { enabled: false, domain: "", localPart: "vb", cleanup: "after-run" };

export function SignUpRow({ slug, setup, productionData }: { slug: string; setup: ProjectSetup; productionData: boolean }) {
  const saved = setup.signUp ?? DEFAULT;
  const [draft, setDraft] = useState<SignUpSetting>(saved);
  const [error, setError] = useState<string | null>(null);
  const [counts, setCounts] = useState<{ issued: number; pending: number; cleanup: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(setup.signUp ?? DEFAULT), [setup.signUp]);
  const load = () => void api.localEnv(slug).then((s) => setCounts({ ...s.signups, cleanup: !!s.plan.cleanup }), () => setCounts(null));
  useEffect(load, [slug]);

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const preview = draft.domain.trim() ? `${draft.localPart || "vb"}+r7k2@${draft.domain.trim()}` : null;
  const save = async (next: SignUpSetting) => {
    setBusy(true);
    setError(null);
    try {
      await api.saveSetup(slug, { signUp: next });
    } catch (err) {
      setError(errorMessage(err));
      setDraft(saved);
    }
    setBusy(false);
  };
  const cleanUp = async () => {
    const r = await action(() => localenvApi.cleanupSignups(slug), { success: "Fresh accounts cleaned up" });
    if (r) load();
  };

  return (
    <div className="signup">
      <Switch
        checked={draft.enabled}
        disabled={busy}
        onChange={(enabled) => {
          const next = { ...draft, enabled };
          setDraft(next);
          if (!enabled || next.domain.trim()) void save(next);
        }}
        label="Allow a fresh test account for sign-up flows"
        description={
          productionData
            ? "Needs the local environment in use for captures: this app runs against production data."
            : "Only for sign-up and onboarding flows (signup-*, onboarding-*). Every run gets its own address and password; every other flow signs in as a role."
        }
      />
      {draft.enabled && (
        <div className="signup__fields">
          <TextField label="Domain you receive mail on" size="sm" value={draft.domain} placeholder="example.com" onChange={(e) => setDraft({ ...draft, domain: e.target.value })} />
          <TextField label="Local part" size="sm" mono value={draft.localPart} onChange={(e) => setDraft({ ...draft, localPart: e.target.value })} />
          <Select
            label="Clean up"
            size="sm"
            value={draft.cleanup}
            onChange={(e) => setDraft({ ...draft, cleanup: e.target.value as SignUpSetting["cleanup"] })}
            options={[
              { value: "after-run", label: "After each run" },
              { value: "manual", label: "When I say so" },
            ]}
          />
          <Button size="sm" variant="primary" disabled={!dirty || !draft.domain.trim()} loading={busy} onClick={() => void save(draft)}>
            Save
          </Button>
        </div>
      )}
      {draft.enabled && preview && <p className="signup__preview">Example: <code>{preview}</code></p>}
      {error && <p className="signup__error" role="alert">{error}</p>}
      {counts && counts.issued > 0 && (
        <p className="signup__preview">
          {counts.issued} fresh account{counts.issued === 1 ? "" : "s"}, {counts.pending} not cleaned
          {counts.pending > 0 && (
            <>
              {" · "}
              <Button size="sm" variant="ghost" disabled={!counts.cleanup} onClick={() => void cleanUp()}>
                Clean up now
              </Button>
              {!counts.cleanup && " (no localEnv.cleanup command yet: the seed thread writes one)"}
            </>
          )}
        </p>
      )}
    </div>
  );
}
