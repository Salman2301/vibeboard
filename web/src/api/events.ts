// Live events: Server-Sent Events from GET /api/events (`data:` = VibeBoardEvent JSON,
// `id:` = seq), with reconnect + exponential backoff.
//
//   const stop = connectEvents({ onEvent: (e) => …, onState: (s) => … });
//
// Reconnects: EventSource retries by itself and sends Last-Event-ID; when it gives up
// (HTTP error, daemon restarted) we open a new one after a backoff and pass the last
// seq as ?since=<seq> as well. Either way the first event after a reconnect is a
// "hello"; consumers should revalidate what they show (see state/live.ts).
import type { VibeBoardEvent } from "../../../src/shared/types";
import { EVENTS_URL } from "./client";

export type ConnectionState = "connecting" | "open" | "reconnecting" | "closed";

export interface EventHandlers {
  onEvent: (event: VibeBoardEvent, seq: number | null) => void;
  onState?: (state: ConnectionState, info: { attempt: number; retryInMs: number | null }) => void;
}

const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 15000];

export function connectEvents(handlers: EventHandlers): () => void {
  return connectSse(handlers);
}

function connectSse({ onEvent, onState }: EventHandlers): () => void {
  let es: EventSource | null = null;
  let closed = false;
  let attempt = 0;
  let lastSeq: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const open = () => {
    if (closed) return;
    onState?.(attempt === 0 ? "connecting" : "reconnecting", { attempt, retryInMs: null });
    const url = lastSeq ? `${EVENTS_URL}?since=${encodeURIComponent(lastSeq)}` : EVENTS_URL;
    es = new EventSource(url, { withCredentials: true });
    es.onopen = () => {
      attempt = 0;
      onState?.("open", { attempt, retryInMs: null });
    };
    es.onmessage = (msg) => {
      if (msg.lastEventId) lastSeq = msg.lastEventId;
      let event: VibeBoardEvent;
      try {
        event = JSON.parse(msg.data) as VibeBoardEvent;
      } catch {
        return;
      }
      // The daemon omits SSE `id:` on hello specifically for a lossless backlog replay (resume).
      const seq = msg.lastEventId ? Number(msg.lastEventId) : null;
      onEvent(event, seq !== null && Number.isFinite(seq) ? seq : null);
    };
    es.onerror = () => {
      if (closed || !es) return;
      if (es.readyState === EventSource.CONNECTING) {
        // The browser is retrying on its own (with Last-Event-ID).
        attempt += 1;
        onState?.("reconnecting", { attempt, retryInMs: null });
        return;
      }
      // CLOSED: the browser gave up; back off and open a new one.
      es.close();
      es = null;
      const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] + Math.round(Math.random() * 250);
      attempt += 1;
      onState?.("reconnecting", { attempt, retryInMs: delay });
      timer = setTimeout(open, delay);
    };
  };

  const onOnline = () => {
    if (!es && !closed) {
      if (timer) clearTimeout(timer);
      open();
    }
  };
  window.addEventListener("online", onOnline);
  open();

  return () => {
    closed = true;
    window.removeEventListener("online", onOnline);
    if (timer) clearTimeout(timer);
    es?.close();
    es = null;
    onState?.("closed", { attempt: 0, retryInMs: null });
  };
}
