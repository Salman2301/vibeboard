// The board's one-line strip while a new project is being set up: "Setting up · step 3 of 5 · Open". It goes away
// when every step is done or skipped (and never shows for projects that were set up before the checklist).
import { Link, paths } from "../router";
import type { ProjectSummary } from "../../../src/shared/types";
import { useAppStore, useSetup } from "../state";
import { Spinner } from "../ui";
import { useOnboarding } from "./Onboarding";
import "./localenv.css";

export function OnboardingStrip({ project }: { project: string }) {
  const owner = useAppStore((s) => s.viewer?.role === "owner");
  const { data } = useOnboarding(project, owner);
  if (!owner || !data || !data.active || data.done) return null;
  const at = Math.max(0, data.steps.findIndex((s) => s.state !== "done" && s.state !== "skipped"));
  const step = data.steps[at];
  const failed = data.steps.find((s) => s.state === "failed");
  return (
    <div className="onbstrip" role="status">
      {data.chain || step.state === "running" ? <Spinner size={12} /> : null}
      <span className="onbstrip__text">
        Setting up · step {at + 1} of {data.steps.length}
        {failed ? ` · ${failed.reason ?? "a step failed"}` : step.reason ? ` · ${step.reason}` : ""}
      </span>
      <Link className="onbstrip__open" to={paths.setup(project, "start")}>
        Open
      </Link>
    </div>
  );
}

/** Home: a project whose init thread handed in a proposal that nobody confirmed yet. */
export function SetupProposalNudges({ projects }: { projects: ProjectSummary[] }) {
  return (
    <>
      {projects.map((p) => (
        <ProposalNudge key={p.id} project={p} />
      ))}
    </>
  );
}

function ProposalNudge({ project }: { project: ProjectSummary }) {
  const setup = useSetup(project.slug).data;
  if (setup?.state !== "proposed") return null;
  return (
    <div className="onbstrip onbstrip--home" role="status">
      <span className="onbstrip__text">
        {project.name} · Setup proposal waiting
      </span>
      <Link className="onbstrip__open" to={paths.setup(project.slug, "initialize")}>
        Review
      </Link>
    </div>
  );
}
