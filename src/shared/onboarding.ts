// The Get started checklist after Add project (Setup → Get started, the board's strip, the home card).
import type { ISODate } from "./types.ts";

export type OnboardingStepId = "read" | "explore" | "services" | "signins" | "warm";
export const ONBOARDING_STEPS: readonly OnboardingStepId[] = ["read", "explore", "services", "signins", "warm"];

export type OnboardingState = "todo" | "running" | "needs-you" | "done" | "failed" | "skipped";

export interface OnboardingStep {
  id: OnboardingStepId;
  state: OnboardingState;
  /** One line: what is happening, what failed or why it was skipped. */
  reason: string | null;
  /** Skipped by the owner (Undo skip brings it back), not skipped because there is nothing to do. */
  skippedByOwner?: boolean;
  startedAt: ISODate | null;
  finishedAt: ISODate | null;
  /** The thread behind the step (init, explore, auto-seed). */
  taskId: string | null;
  /** About how long it takes the first time, in seconds. */
  estimateSec: number;
}

/** GET /api/p/:project/onboarding */
export interface Onboarding {
  steps: OnboardingStep[];
  /** Every step is done or skipped. */
  done: boolean;
  /** Show the board strip: the project was added with Add project (or the owner ran the chain) and is not done. */
  active: boolean;
  /** "Do the rest for me" is running now; `current` is the step it is on. */
  chain: { current: OnboardingStepId; startedAt: ISODate } | null;
  /** When the setup started (the init thread's start), for the elapsed timer. */
  startedAt: ISODate | null;
}

/** What is kept in setup.json (the rest of Onboarding is computed). */
export interface OnboardingMemo {
  /** Added with Add project, or the chain was run: the strip applies. */
  started?: boolean;
  skipped?: OnboardingStepId[];
  /** When the warm row was first done: it stays done after its sessions end (idle, or a run took the table). */
  warmedAt?: ISODate;
  /** The chain's last failure, kept until the next run: "step: reason". */
  failed?: { step: OnboardingStepId; reason: string } | null;
}
