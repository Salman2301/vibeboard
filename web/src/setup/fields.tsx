// Form fields shared by the setup page and the project nav's "New explore page" dialog:
//   <BranchField slug={slug} value={branch} onChange={setBranch} />   any name, with the repo's branches suggested
//   <BudgetField value={budget} onChange={setBudget} />               10 / 20 / 50 / 100 or a custom number
import { useEffect, useId, useState } from "react";
import type { GitRefInfo } from "../../../src/shared/types";
import { api } from "../api";
import { Segmented, TextField, cx } from "../ui";
import type { TextFieldProps } from "../ui/fields";

/** Environment ids are page slugs: lower-case letters, digits and dashes. */
export const ENV_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** An environment id from a branch name: "release/Staging" → "staging". */
export const envIdFrom = (branch: string): string =>
  branch
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

/** What is wrong with a deployed URL (null when fine or empty): http(s), and never a user or password in it. */
export function urlProblem(url: string): string | null {
  const u = url.trim();
  return u && !/^https?:\/\/[^\s/@]+(\/\S*)?$/.test(u) ? "An http(s) URL, without a user or password." : null;
}

// One refs request per project at a time, reused for a short while (the setup page has a field per environment).
const refsCache = new Map<string, { at: number; refs: Promise<GitRefInfo[]> }>();
const REFS_TTL_MS = 30_000;

function gitRefs(slug: string): Promise<GitRefInfo[]> {
  const hit = refsCache.get(slug);
  if (hit && Date.now() - hit.at < REFS_TTL_MS) return hit.refs;
  const refs = api.gitRefs(slug).catch(() => [] as GitRefInfo[]);
  refsCache.set(slug, { at: Date.now(), refs });
  return refs;
}

/** Branch names to suggest: local branches first, then remote-only ones without their "origin/". */
function branchNames(refs: GitRefInfo[]): { name: string; remote: boolean }[] {
  const out = new Map<string, boolean>();
  for (const r of refs) if (!r.isRemote) out.set(r.name, false);
  for (const r of refs) {
    if (!r.isRemote) continue;
    const name = r.name.replace(/^[^/]+\//, "");
    if (name !== "HEAD" && !out.has(name)) out.set(name, true);
  }
  return [...out].map(([name, remote]) => ({ name, remote }));
}

export function BranchField({ slug, value, onChange, label = "Branch", ...rest }: { slug: string; value: string; onChange: (branch: string) => void } & Omit<TextFieldProps, "value" | "onChange" | "list">) {
  const listId = useId();
  const [names, setNames] = useState<{ name: string; remote: boolean }[]>([]);
  useEffect(() => {
    let live = true;
    void gitRefs(slug).then((refs) => live && setNames(branchNames(refs)));
    return () => {
      live = false;
    };
  }, [slug]);
  return (
    <>
      <TextField label={label} mono icon="git-branch" value={value} onChange={(e) => onChange(e.target.value.trim())} list={listId} autoComplete="off" spellCheck={false} {...rest} />
      <datalist id={listId}>
        {names.map((b) => (
          <option key={b.name} value={b.name} label={b.remote ? "on origin" : undefined} />
        ))}
      </datalist>
    </>
  );
}

const PRESETS = [10, 20, 50, 100] as const;

/** New screens one Explore may capture. Agent time is not capped, so the copy says so. */
export function BudgetField({ value, onChange, label = "Explore budget", className }: { value: number; onChange: (budget: number) => void; label?: string; className?: string }) {
  const preset = (PRESETS as readonly number[]).includes(value) ? String(value) : "custom";
  const [custom, setCustom] = useState(preset === "custom");
  return (
    <div className={cx("budget-field", className)}>
      <span className="budget-field__label">{label}</span>
      <div className="budget-field__row">
        <Segmented
          label={label}
          size="sm"
          value={custom ? "custom" : preset}
          onChange={(id) => {
            if (id === "custom") return setCustom(true);
            setCustom(false);
            onChange(Number(id));
          }}
          items={[...PRESETS.map((n) => ({ id: String(n), label: String(n) })), { id: "custom", label: "Custom" }]}
        />
        {custom && (
          <TextField
            label="New screens"
            hideLabel
            size="sm"
            type="number"
            min={1}
            max={500}
            value={String(value)}
            onChange={(e) => onChange(Math.max(1, Math.min(500, Math.round(Number(e.target.value) || 1))))}
            className="budget-field__custom"
          />
        )}
      </div>
      <span className="budget-field__hint">Up to {value} new screens per Explore (agent time is not capped). Screens the board already has don't count.</span>
    </div>
  );
}
