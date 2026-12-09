// A run's log file (<runDir>/run.log): every line redacted before it reaches disk,
// with the last lines kept in memory for the live log tail.
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import type { Redactor } from "./redact.ts";

const TAIL = 40;

export class RunLog {
  readonly path: string;
  readonly tail: string[] = [];
  private stream: WriteStream | null;
  private readonly redactor: Redactor;
  private readonly onLine: (() => void) | null;

  constructor(path: string, redactor: Redactor, onLine?: () => void) {
    this.path = path;
    this.redactor = redactor;
    this.onLine = onLine ?? null;
    mkdirSync(dirname(path), { recursive: true });
    this.stream = createWriteStream(path, { flags: "a" });
    this.stream.on("error", () => {
      this.stream = null;
    });
  }

  line(text: string): void {
    for (const raw of text.split(/\r?\n/)) {
      const line = this.redactor.redact(stripAnsi(raw));
      this.stream?.write(`${line}\n`);
      if (line.trim()) {
        this.tail.push(line);
        if (this.tail.length > TAIL) this.tail.shift();
      }
    }
    this.onLine?.();
  }

  section(title: string): void {
    this.line(`== ${title} (${new Date().toISOString()})`);
  }

  close(): Promise<void> {
    const stream = this.stream;
    this.stream = null;
    if (!stream) return Promise.resolve();
    return new Promise((resolve) => stream.end(() => resolve()));
  }
}

export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");
}

/** The last `n` non-empty lines of a file, reading only its end. */
export async function tailFile(path: string, n = TAIL, maxBytes = 32 * 1024): Promise<string[]> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return [];
  }
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buf = Buffer.alloc(length);
    await handle.read(buf, 0, length, size - length);
    return buf
      .toString("utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim() !== "")
      .slice(-n);
  } finally {
    await handle.close();
  }
}
