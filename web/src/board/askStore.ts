// The board's bottom bar ("Ask T3"): what is being written and what is attached, per project, and the question
// whose answer shows above the bar.
// Anything on the board can be attached from where it is (a section, a lane, a screen), which
// opens the bar with that item as a chip.
import { create } from "zustand";
import type { Attachment, Id, TaskContextRef } from "../../../src/shared/types";

/** question (the default): an answer, no edits · ask: a change (the UI calls it Change) · explore · new-flow. */
export type AskKind = "question" | "ask" | "explore" | "new-flow";

/** A question sent from the bar: its answer streams into the popover above it. */
export interface AskAnswerState {
  taskId: Id;
  /** What was asked, to relaunch it as a change. */
  text: string;
  items: TaskContextRef[];
}

export interface AskState {
  project: string;
  open: boolean;
  kind: AskKind;
  text: string;
  items: TaskContextRef[];
  uploads: Attachment[];
  uploading: number;
  /** Bumped to focus the input (after an attach from the board). */
  focusAt: number;
  answer: AskAnswerState | null;
}

const blank = (project: string): AskState => ({ project, open: false, kind: "question", text: "", items: [], uploads: [], uploading: 0, focusAt: 0, answer: null });

export const useAsk = create<AskState>(() => blank(""));

const sameRef = (a: TaskContextRef, b: TaskContextRef) => a.kind === b.kind && a.id === b.id;

/** The board mounted for a project: keep the draft when it is the same project. */
export function initAsk(project: string): void {
  if (useAsk.getState().project !== project) useAsk.setState(blank(project));
}

export function openAsk(opts: { kind?: AskKind; text?: string } = {}): void {
  useAsk.setState(() => ({ open: true, focusAt: Date.now(), ...(opts.kind ? { kind: opts.kind } : {}), ...(opts.text !== undefined ? { text: opts.text } : {}) }));
}

export function closeAsk(): void {
  useAsk.setState({ open: false });
}

/** Attach board items (deduplicated) and open the bar. */
export function attachToAsk(refs: TaskContextRef | TaskContextRef[], opts: { open?: boolean } = {}): void {
  const list = Array.isArray(refs) ? refs : [refs];
  useAsk.setState((s) => ({
    items: [...s.items, ...list.filter((r) => !s.items.some((i) => sameRef(i, r)))],
    ...(opts.open === false ? {} : { open: true, focusAt: Date.now() }),
  }));
}

export function detachFromAsk(ref: TaskContextRef): void {
  useAsk.setState((s) => ({ items: s.items.filter((i) => !sameRef(i, ref)) }));
}

export function patchAsk(patch: Partial<AskState> | ((s: AskState) => Partial<AskState>)): void {
  useAsk.setState(patch);
}

/** Clear the draft (the answer popover stays). */
export function resetAsk(): void {
  useAsk.setState((s) => ({ ...blank(s.project), answer: s.answer }));
}

export function showAnswer(answer: AskAnswerState | null): void {
  useAsk.setState({ answer });
}
