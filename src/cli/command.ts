// The shape of one `vibeboard <command>`.
import type { FlagSpec, Io, ParsedArgs } from "./args.ts";

export interface Command {
  name: string;
  /** One line for `vibeboard --help`. */
  summary: string;
  /** Full help text for `vibeboard <command> --help`. */
  usage: string;
  flags: FlagSpec;
  /** Resolves the exit code, or null when the process keeps running (serve). */
  run(args: ParsedArgs, io: Io): Promise<number | null>;
}

export const OK = "✓";
export const FAIL = "✗";
export const WARN = "!";
export const SKIP = "–";
