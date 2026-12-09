// Toast queue (no React here, so the state layer can raise toasts too).
//
//   toast({ title: "Try 2 of #12 ready", body: "Home · Today", tone: "try", action: { label: "Review", onClick } });
//   toast.error("Couldn't send", err);   toast.success("Applied");   dismissToast(id)
import { createStore } from "zustand/vanilla";

export type ToastTone = "neutral" | "success" | "error" | "warning" | "agent" | "try";

export interface Toast {
  id: string;
  title: string;
  body?: string;
  tone: ToastTone;
  action?: { label: string; onClick: () => void };
  /** ms; 0 = sticky until dismissed. Default 5000 (errors 8000). */
  duration: number;
  createdAt: number;
}

export type ToastInput = Partial<Omit<Toast, "id" | "createdAt">> & { title: string; id?: string };

export const toastStore = createStore<{ toasts: Toast[] }>(() => ({ toasts: [] }));

let seq = 0;
const MAX = 4;

export function toast(input: ToastInput): string {
  const id = input.id ?? `t${++seq}`;
  const t: Toast = {
    id,
    title: input.title,
    body: input.body,
    tone: input.tone ?? "neutral",
    action: input.action,
    duration: input.duration ?? (input.tone === "error" ? 8000 : 5000),
    createdAt: Date.now(),
  };
  toastStore.setState((s) => {
    const rest = s.toasts.filter((x) => x.id !== id);
    return { toasts: [...rest, t].slice(-MAX) };
  });
  return id;
}

export function dismissToast(id: string): void {
  toastStore.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

function messageOf(err: unknown): string | undefined {
  if (err === undefined || err === null) return undefined;
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return undefined;
}

toast.success = (title: string, body?: string) => toast({ title, body, tone: "success" });
toast.error = (title: string, err?: unknown) => toast({ title, body: messageOf(err), tone: "error" });
toast.warning = (title: string, body?: string) => toast({ title, body, tone: "warning" });
toast.info = (title: string, body?: string) => toast({ title, body, tone: "neutral" });
