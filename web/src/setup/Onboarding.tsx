// Setup → Get started: five steps after Add project, with honest first-time estimates (about 10 minutes, then
// quick UI changes) and an elapsed timer. One primary button: "Do the rest for me" runs steps 3 to 5 in the daemon,
// one at a time, and stops on the first failure with its reason. Steps 1 and 2 run alongside. Rows can be skipped.
import { useCallback, useEffect, useState } from "react";
import type { Onboarding, OnboardingState, OnboardingStep, OnboardingStepId } from "../../../src/shared/onboarding";
import { api, errorMessage } from "../api";
import { localenvApi } from "../api/localenv";
import { Link, navigate, paths } from "../router";
import { action, usePages, useT3, useTask } from "../state";
import { Button, Elapsed, ErrorState, Icon, SkeletonText, Spinner, cx, useInterval } from "../ui";
import { warmApi } from "../api/warm";
import { WarmOpensAt } from "./WarmOpensAt";
import "./localenv.css";

const LABEL: Record<OnboardingStepId, string> = {
  read: "Read the repo",
  explore: "Explore the pages",
  services: "Local services",
  signins: "Sign-ins and test data",
  warm: "Warm table ready",
};
const HINT: Record<OnboardingStepId, string> = {
  read: "T3 reads the repo and proposes roles and routes. Confirm below.",
  explore: "Writes flows for the pages and captures them in the background.",
  services: "Starts the app's database and other services, when it has any.",
  signins: "Migrates, seeds and saves a sign-in per role.",
  warm: "A worktree on the latest main with dependencies installed, and a browser or simulator held at each warm screen: one signed in per role, else the login screen.",
};

export const estimateText = (sec: number): string => (sec < 90 ? "about a minute" : `about ${Math.round(sec / 60)} min`);

/** The hook behind the checklist and the board's strip: loads, then polls while something runs. */
export function useOnboarding(slug: string, enabled = true): { data: Onboarding | null; error: string | null; reload: () => void; set: (o: Onboarding) => void } {
  const [data, setData] = useState<Onboarding | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    if (!enabled) return;
    localenvApi.onboarding(slug).then(
      (o) => (setData(o), setError(null)),
      (err: unknown) => setError(errorMessage(err)),
    );
  }, [slug, enabled]);
  useEffect(() => {
    reload();
    // Threads, runs, setup and the stack move the steps: refetch soon after (one fetch for a burst of events).
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(reload, 400);
    };
    window.addEventListener("vb-localenv", soon);
    window.addEventListener("vb-onboarding", soon);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener("vb-localenv", soon);
      window.removeEventListener("vb-onboarding", soon);
    };
  }, [reload]);
  const busy = !!data && (!!data.chain || data.steps.some((s) => s.state === "running"));
  useInterval(reload, busy ? 3_000 : data && !data.done ? 15_000 : null);
  return { data, error, reload, set: setData };
}

function Glyph({ state }: { state: OnboardingState }) {
  if (state === "running") return <Spinner size={14} label="Running" />;
  if (state === "done") return <Icon name="check-circle" size={15} className="onb__ok" />;
  if (state === "failed") return <Icon name="error" size={15} className="onb__bad" />;
  if (state === "needs-you") return <Icon name="info" size={15} className="onb__wait" />;
  return <span className={cx("onb__dot", state === "skipped" && "is-skipped")} aria-hidden="true" />;
}

function ThreadLink({ slug, taskId }: { slug: string; taskId: string | null }) {
  const { data: task } = useTask(taskId);
  return task ? (
    <Link className="onb__link" to={paths.task(slug, task.number)}>
      Thread #{task.number}
    </Link>
  ) : null;
}

export function OnboardingCard({ slug }: { slug: string }) {
  const { data, error, reload, set } = useOnboarding(slug);
  const [busy, setBusy] = useState<string | null>(null);
  // Reading the repo is a T3 thread: without T3 the row says so and connects it, instead of parking a thread.
  const t3 = useT3().data;
  const pages = usePages(slug);
  const noT3 = !!t3 && !t3.connected;
  if (error && !data) return <ErrorState size="compact" error={error} onRetry={reload} />;
  if (!data) return <SkeletonText lines={5} />;

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    const res = await action(fn);
    setBusy(null);
    if (res && typeof res === "object" && "steps" in (res as object)) set(res as Onboarding);
    else reload();
  };
  const basePage = pages.data?.find((pg) => pg.base) ?? null;
  const primary = (s: OnboardingStep): { label: string; run: () => void } | null => {
    // Warmed up before: the warm screens can change since, so a new warm-up stays one click away.
    if (s.id === "warm" && s.state === "done") return { label: "Warm up", run: () => void act("warm", () => warmApi.prepare(slug)) };
    if (s.id === "read" && s.state === "running" && noT3) return { label: "Connect T3", run: () => navigate(paths.settings("overview")) };
    if (s.state === "running" || s.state === "done" || s.state === "skipped") return null;
    switch (s.id) {
      case "read":
        if (s.state === "needs-you") return { label: "Review", run: () => navigate(paths.setup(slug, "initialize")) };
        return noT3 ? { label: "Connect T3", run: () => navigate(paths.settings("overview")) } : { label: "Start", run: () => void act("read", () => api.initializeProject(slug)) };
      case "explore":
        if (noT3 || !basePage || data.steps.find((x) => x.id === "read")?.state !== "done") return null;
        return { label: "Start", run: () => void act("explore", () => api.exploreMore(slug, basePage.id)) };
      case "services":
        return { label: s.state === "failed" ? "Try again" : "Start", run: () => void act("services", () => api.localEnvAction(slug, "up")) };
      case "signins":
        return { label: s.state === "needs-you" ? "Review" : "Set up sign-ins", run: () => navigate(paths.setup(slug, "sign-ins")) };
      case "warm":
        return { label: s.state === "failed" ? "Try again" : "Prepare", run: () => void act("warm", () => localenvApi.onboardingRun(slug, "warm")) };
    }
  };
  const rest = data.steps.filter((s) => s.id === "services" || s.id === "signins" || s.id === "warm");
  const restOpen = rest.some((s) => s.state !== "done" && s.state !== "skipped");

  return (
    <div className="onb">
      <p className="onb__lead">
        {data.done ? "All set. Changes show up quickly now." : "About 10 minutes the first time, then quick UI changes."}
        {data.startedAt && !data.done && (
          <>
            {" "}
            <span className="onb__elapsed">
              <Elapsed since={data.startedAt} /> so far
            </span>
          </>
        )}
      </p>
      <ol className="onb__steps">
        {data.steps.map((s, i) => {
          const p = primary(s);
          const current = data.chain?.current === s.id;
          return (
            <li key={s.id} className={cx("onb__row", `is-${s.state}`, current && "is-current", s.id === "warm" && s.state !== "skipped" && "has-warm")}>
              <Glyph state={s.state} />
              <span className="onb__num">{i + 1}</span>
              <span className="onb__label" title={HINT[s.id]}>
                {LABEL[s.id]}
              </span>
              <span className="onb__reason" title={s.reason ?? HINT[s.id]}>
                {s.id === "read" && s.state === "todo" && noT3
                  ? "Needs T3 Code. Connect it, then Start: T3 reads the repo and proposes roles and routes."
                  : (s.reason ?? (s.state === "todo" || s.state === "running" ? `${HINT[s.id]} ${s.state === "todo" ? `(${estimateText(s.estimateSec)})` : ""}` : ""))}
              </span>
              <ThreadLink slug={slug} taskId={s.taskId} />
              {p && (
                // The label is a verb; the row says what it acts on, so the button's name does too.
                <Button size="sm" loading={busy === s.id} onClick={p.run} aria-label={`${p.label}: ${LABEL[s.id]}`}>
                  {p.label}
                </Button>
              )}
              {s.state === "skipped" ? (
                s.skippedByOwner && (
                <Button size="sm" variant="ghost" onClick={() => void act("skip", () => localenvApi.onboardingSkip(slug, s.id, false))}>
                  Undo skip
                </Button>
                )
              ) : s.state !== "done" && s.state !== "running" ? (
                <Button size="sm" variant="ghost" onClick={() => void act("skip", () => localenvApi.onboardingSkip(slug, s.id))}>
                  Skip
                </Button>
              ) : null}
              {s.id === "warm" && s.state !== "skipped" && <WarmOpensAt slug={slug} refreshKey={`${s.state}:${s.reason ?? ""}`} />}
            </li>
          );
        })}
      </ol>
      {restOpen && (
        <div className="onb__foot">
          <Button variant="primary" size="sm" icon="zap" loading={!!data.chain || busy === "run"} onClick={() => void act("run", () => localenvApi.onboardingRun(slug))}>
            Do the rest for me
          </Button>
          <span className="onb__muted">{data.chain ? `Working on step ${data.steps.findIndex((s) => s.id === data.chain!.current) + 1}. It stops if something fails.` : "Steps 3 to 5, one at a time. It stops if something fails."}</span>
        </div>
      )}
    </div>
  );
}
