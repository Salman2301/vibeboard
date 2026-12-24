// Answers worked out once and handed out again until something they depend on changes.
//
// The daemon is the database's only writer, so SQLite's own counters say whether any row changed since an answer was
// made: `total_changes()` counts this connection's writes, `PRAGMA data_version` moves when another connection commits.
// Anything else an answer depends on (the git state, the config) goes into its key.
import type { DatabaseSync } from "node:sqlite";

interface Entry {
  key: string;
  at: number;
  value: unknown;
}

export class DbMemo {
  readonly #db: DatabaseSync;
  readonly #entries = new Map<string, Entry>();
  readonly #max: number;

  constructor(db: DatabaseSync, max = 100) {
    this.#db = db;
    this.#max = max;
  }

  /** Moves with every write to the database. */
  stamp(): string {
    const { n } = this.#db.prepare("SELECT total_changes() AS n").get() as { n: number };
    const { data_version } = this.#db.prepare("PRAGMA data_version").get() as { data_version: number };
    return `${n}.${data_version}`;
  }

  /**
   * The answer called `name`: the last one while the database and `parts` are as they were and it is younger than
   * `maxAgeMs`, else `make()`. Callers that arrive while it is being made share it; a failure is not kept. The value is
   * shared: nobody may change it.
   */
  get<T extends object>(name: string, parts: readonly unknown[], maxAgeMs: number, make: () => Promise<T>): Promise<T> {
    return this.#keep(name, parts, maxAgeMs, () => {
      const value = make().then(shared);
      value.catch(() => {
        if (this.#entries.get(name)?.value === value) this.#entries.delete(name);
      });
      return value;
    });
  }

  /** The same for an answer that is made without waiting. */
  now<T extends object>(name: string, parts: readonly unknown[], maxAgeMs: number, make: () => T): T {
    return this.#keep(name, parts, maxAgeMs, () => shared(make()));
  }

  #keep<V>(name: string, parts: readonly unknown[], maxAgeMs: number, make: () => V): V {
    const key = `${this.stamp()} ${JSON.stringify(parts)}`;
    const known = this.#entries.get(name);
    if (known && known.key === key && Date.now() - known.at < maxAgeMs) return known.value as V;
    const value = make();
    this.#entries.delete(name);
    this.#entries.set(name, { key, at: Date.now(), value });
    if (this.#entries.size > this.#max) this.#entries.delete(this.#entries.keys().next().value as string);
    return value;
  }
}

/** The JSON (and optional gzip copy) of values handed out more than once and never changed. */
interface SharedEntry {
  json: string | null;
  gzip: Promise<Buffer> | null;
}

const texts = new WeakMap<object, SharedEntry>();

/** Mark a value as never changing from here on, so its JSON is only written once (jsonOf). */
export function shared<T extends object>(value: T): T {
  if (!texts.has(value)) texts.set(value, { json: null, gzip: null });
  return value;
}

/** A value's JSON; a shared value's is kept with it. */
export function jsonOf(value: unknown): string {
  const kept = typeof value === "object" && value !== null ? texts.get(value) : undefined;
  if (!kept) return JSON.stringify(value) ?? "null";
  return (kept.json ??= JSON.stringify(value));
}

/** Compressed JSON bytes for a shared value, memoized per encoding; null for unshared values. */
export function compressedJsonOf(value: unknown, encoding: "gzip", compress: (text: string) => Promise<Buffer>): Promise<Buffer> | null {
  const kept = typeof value === "object" && value !== null ? texts.get(value) : undefined;
  if (!kept) return null;
  const text = (kept.json ??= JSON.stringify(value));
  const cached = kept[encoding];
  if (cached) return cached;
  const promise = compress(text);
  kept[encoding] = promise;
  promise.catch(() => {
    if (kept[encoding] === promise) kept[encoding] = null;
  });
  return promise;
}
