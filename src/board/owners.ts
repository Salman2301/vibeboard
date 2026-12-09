// Which flow to run for a screen. Only a screen's owner records its versions, and a flow made for the screen records
// its tries; a journey that merely passes through captures nothing for it (docs/plans/screen-flows-and-store.md,
// decision 3). While the owner is quarantined, the flow run in its place records the screen (ingest, recordsShot).
// Sync decides the owner (sync.ts); captures and task turns read it from here.
import type { DatabaseSync } from "node:sqlite";
import type { Flow } from "../shared/types.ts";
import { all } from "./rows.ts";

/** Screen id -> the flow that owns it, for the screens on the board. */
export function screenOwners(db: DatabaseSync, projectId: string): Map<string, string> {
  const rows = all<{ id: string; flow_id: string }>(db, "SELECT id, flow_id FROM screens WHERE project_id = ? AND removed_at IS NULL", projectId);
  return new Map(rows.map((r) => [r.id, r.flow_id]));
}

/** Among the flows that take a screen: its owner, else one made for it, else the first. */
export function flowForScreen<F extends Pick<Flow, "id" | "targetScreen">>(takers: readonly F[], screenId: string, owner: string | undefined): F | undefined {
  return takers.find((f) => f.id === owner) ?? takers.find((f) => f.targetScreen === screenId) ?? takers[0];
}
