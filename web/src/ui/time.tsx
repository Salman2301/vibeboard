// Time formatting and an auto-updating <RelativeTime>. One shared ticker drives every instance.
import { useEffect, useState, useSyncExternalStore } from "react";

let now = Date.now();
const subs = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function subscribe(cb: () => void): () => void {
  subs.add(cb);
  if (!timer) {
    timer = setInterval(() => {
      now = Date.now();
      for (const s of subs) s();
    }, 15_000);
  }
  return () => {
    subs.delete(cb);
    if (subs.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/** Current time, re-rendering every 15 s. */
export function useNow(): number {
  return useSyncExternalStore(subscribe, () => now);
}

// Making a formatter is the slow part (toLocaleString makes one per call), and lists show thousands of times.
const DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const DAY_YEAR = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const FULL = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
const rtf = typeof Intl !== "undefined" ? new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" }) : null;

/** "just now", "3 min ago", "yesterday", "in 5 days", then a date. */
export function formatRelative(date: string | number | Date, at: number = Date.now()): string {
  const t = new Date(date).getTime();
  if (!Number.isFinite(t)) return "";
  const diff = (t - at) / 1000;
  const abs = Math.abs(diff);
  // `at` comes from a shared ticker that can lag a few seconds: anything this close is "just now".
  if (abs < 45) return "just now";
  if (!rtf) return new Date(t).toLocaleString();
  if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), "hour");
  if (abs < 86400 * 7) return rtf.format(Math.round(diff / 86400), "day");
  if (abs < 86400 * 30) return rtf.format(Math.round(diff / (86400 * 7)), "week");
  const d = new Date(t);
  return (d.getFullYear() === new Date(at).getFullYear() ? DAY : DAY_YEAR).format(d);
}

/** Full date for titles: "Sat, Oct 25, 2026, 9:41 PM". */
export function formatDateTime(date: string | number | Date): string {
  const d = new Date(date);
  return Number.isFinite(d.getTime()) ? FULL.format(d) : "";
}

/** "42s", "3m 05s", "1h 12m". */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "–";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

export function RelativeTime({ date, className, prefix }: { date: string | number | Date | null | undefined; className?: string; prefix?: string }) {
  const at = useNow();
  if (date === null || date === undefined) return null;
  const iso = new Date(date).toISOString();
  return (
    <time dateTime={iso} title={formatDateTime(date)} className={className}>
      {prefix ? `${prefix} ` : ""}
      {formatRelative(date, Math.max(at, Date.now() - 15_000))}
    </time>
  );
}

/** Live elapsed time since `since` ("3m 05s"), ticking every second while mounted. */
export function Elapsed({ since, until, className }: { since: string | null; until?: string | null; className?: string }) {
  const [t, setT] = useState(() => Date.now());
  useEffect(() => {
    if (!since || until) return;
    const id = setInterval(() => setT(Date.now()), 1000);
    return () => clearInterval(id);
  }, [since, until]);
  if (!since) return null;
  const end = until ? new Date(until).getTime() : t;
  return <span className={className}>{formatDuration(end - new Date(since).getTime())}</span>;
}
