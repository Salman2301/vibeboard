// "Merge as role variants" (docs/plans/screen-flows-and-store.md, decision 12): screens a role-named flow each took
// ("owner-dashboard", "member-dashboard") become one screen ("dashboard") whose role variants keep each history.
// The base member (the first) keeps plain device keys: it is renamed to `into`, or folds into a screen of that name
// that exists already. Every other member's shots move under `<device>@<role>` keys with their version numbers (any
// versions the merged screen took under a key first move up after them), and its comments and arrows follow. Its old
// ids become aliases of the merged screen and its row goes: a row left under the old id would shadow the alias, since
// an id resolves before an alias. A removed screen that still holds the name is set aside first (renamed
// "<into>.removed"): its history is another screen's, never the merged one's. Run when the merge-roles task that
// rewrote the flows is applied; running it again finds nothing left to move.
import type { DatabaseSync } from "node:sqlite";
import type { RoleMerge } from "../shared/types.ts";
import { isRoleVariant, variantKey } from "../shared/variants.ts";
import { parseJson, toJson } from "../core/util.ts";
import { PRIMARY_DEVICE, all, get, run, tx } from "./rows.ts";
import type { ScreenRow } from "./rows.ts";

export interface MergeOutcome {
  /** The merged screen's id. */
  into: string;
  /** The members folded in by this call (none when they already were). */
  moved: { screenId: string; shots: number; comments: number }[];
}

/** Canonical screen id for an id or an alias, as BoardServiceImpl.resolveScreen. */
function resolveId(db: DatabaseSync, projectId: string, idOrAlias: string): string | null {
  const direct = get<{ id: string }>(db, "SELECT id FROM screens WHERE project_id = ? AND id = ?", projectId, idOrAlias);
  if (direct) return direct.id;
  return get<{ id: string }>(db, "SELECT id FROM screens WHERE project_id = ? AND EXISTS (SELECT 1 FROM json_each(screens.aliases) WHERE value = ?)", projectId, idOrAlias)?.id ?? null;
}

function screenRow(db: DatabaseSync, projectId: string, id: string): ScreenRow {
  return get<ScreenRow>(db, "SELECT * FROM screens WHERE project_id = ? AND id = ?", projectId, id) as ScreenRow;
}

/** Every id a screen row has had. */
const idsOf = (row: ScreenRow): string[] => [row.id, ...parseJson<string[]>(row.aliases, [])];

/**
 * Fold `merge` into one screen; null when there is nothing to fold into (no screen named `into` and the base member
 * is gone). In one transaction.
 */
export function mergeRoleRows(db: DatabaseSync, projectId: string, merge: RoleMerge): MergeOutcome | null {
  return tx(db, () => {
    const moved: MergeOutcome["moved"] = [];
    let holder = resolveId(db, projectId, merge.into);
    // A removed screen that held the name (or had it as an old id) is history of another screen: folded in, its old
    // versions would count as newer than the members' and its last shot would show as the merged screen's.
    if (holder && isStaleHolder(db, projectId, holder, merge)) {
      setAside(db, projectId, holder, merge.into);
      holder = null;
    }
    if (!holder) {
      const base = merge.members[0];
      const baseId = base ? resolveId(db, projectId, base.screenId) : null;
      if (!base || !baseId) return null;
      moved.push({ screenId: base.screenId, ...renameInto(db, projectId, baseId, merge.into) });
      holder = merge.into;
    }
    // Resolved now, after the rename: a member already folded in resolves to the merged screen (an alias).
    const ids = merge.members.map((m) => resolveId(db, projectId, m.screenId));
    // A screen of the merged name that is no member (a sync of the new flow made it before the merge ran) has no
    // history of its own yet: the base member's plain keys go there as they are.
    const plainFree = !ids.includes(holder);
    merge.members.forEach((m, i) => {
      const id = ids[i];
      if (!id || id === holder) return;
      moved.push({ screenId: m.screenId, ...moveInto(db, projectId, id, holder as string, i === 0 && plainFree ? null : m.role) });
    });
    return { into: holder, moved };
  });
}

/** A removed screen row holding `into` that is none of the merge's members. */
function isStaleHolder(db: DatabaseSync, projectId: string, holder: string, merge: RoleMerge): boolean {
  if (!screenRow(db, projectId, holder).removed_at) return false;
  const members = new Set(merge.members.map((m) => resolveId(db, projectId, m.screenId)));
  return !members.has(holder);
}

/**
 * A removed screen gives up the name `into`: an old id of it is dropped, and a row named `into` (its shots,
 * comments and arrows with it) moves to a free "<into>.removed[-n]" id. It stays removed.
 */
function setAside(db: DatabaseSync, projectId: string, holder: string, into: string): void {
  const aliases = toJson(parseJson<string[]>(screenRow(db, projectId, holder).aliases, []).filter((id) => id !== into));
  if (holder !== into) {
    run(db, "UPDATE screens SET aliases = ? WHERE project_id = ? AND id = ?", aliases, projectId, holder);
    return;
  }
  const taken = (id: string) => !!get(db, "SELECT 1 AS x FROM screens WHERE project_id = ? AND id = ?", projectId, id);
  let to = `${into}.removed`;
  for (let n = 2; taken(to); n++) to = `${into}.removed-${n}`;
  run(db, "UPDATE screens SET id = ?, aliases = ? WHERE project_id = ? AND id = ?", to, aliases, projectId, holder);
  repoint(db, projectId, "shots", [into], to);
  repoint(db, projectId, "comments", [into], to);
  repointEdges(db, projectId, [into], to);
}

/** The base member takes the merged screen's name: its history keeps its plain keys, its old id is an alias. */
function renameInto(db: DatabaseSync, projectId: string, from: string, to: string): { shots: number; comments: number } {
  const row = screenRow(db, projectId, from);
  const ids = idsOf(row);
  run(db, "UPDATE screens SET id = ?, aliases = ?, removed_at = NULL WHERE project_id = ? AND id = ?", to, toJson([...new Set(ids)].filter((id) => id !== to)), projectId, from);
  const shots = repoint(db, projectId, "shots", ids, to);
  const comments = repoint(db, projectId, "comments", ids, to);
  repointEdges(db, projectId, ids, to);
  return { shots, comments };
}

/**
 * A member folds into `into`: its shots, versions, comments and arrows move there under its role's keys (`role`
 * null: the keys it has, for the base member), its ids become aliases, its row goes.
 */
function moveInto(db: DatabaseSync, projectId: string, memberId: string, into: string, role: string | null): { shots: number; comments: number } {
  const member = screenRow(db, projectId, memberId);
  const target = screenRow(db, projectId, into);
  const ids = idsOf(member);
  const memberSeqs = parseJson<Record<string, number>>(member.device_seqs, {});
  const seqs: Record<string, number> = { "": target.version_seq, ...parseJson<Record<string, number>>(target.device_seqs, {}) };
  const shots = all<{ id: string; device: string; version: number | null }>(db, "SELECT id, device, version FROM shots WHERE project_id = ? AND screen_id IN (SELECT value FROM json_each(?))", projectId, toJson(ids));
  // Each of the member's keys becomes a key of the merged screen: plain keys take the member's role.
  const keys = new Map<string, string>();
  for (const s of shots) if (!keys.has(s.device)) keys.set(s.device, role && !isRoleVariant(s.device) ? variantKey(s.device, role) : s.device);
  for (const [from, to] of keys) {
    const given = from === PRIMARY_DEVICE ? member.version_seq : (memberSeqs[from] ?? 0);
    const count = Math.max(given, ...shots.filter((s) => s.device === from && s.version !== null).map((s) => s.version as number));
    const shifted = makeRoom(db, projectId, into, to, count);
    for (const s of shots.filter((x) => x.device === from)) run(db, "UPDATE shots SET screen_id = ?, device = ? WHERE id = ?", into, to, s.id);
    // The moved history is older than what the merged screen took under that key: its current shot is not current.
    if (shifted > 0) run(db, `UPDATE shots SET state = 'superseded' WHERE state = 'current' AND version IS NOT NULL AND id IN (SELECT value FROM json_each(?))`, toJson(shots.filter((x) => x.device === from).map((x) => x.id)));
    // The key's sequence grows by what moved in before its own versions; a key new to the merged screen takes the member's.
    seqs[to] = shifted > 0 ? (seqs[to] ?? 0) + count : Math.max(seqs[to] ?? 0, count);
  }
  const { "": versionSeq, ...deviceSeqs } = seqs;
  const roles = target.roles == null || role === null ? target.roles : toJson([...new Set([...parseJson<string[]>(target.roles, []), role])]);
  const aliases = [...new Set([...parseJson<string[]>(target.aliases, []), ...ids])].filter((id) => id !== into);
  const firstSeen = member.first_seen_at < target.first_seen_at ? member.first_seen_at : target.first_seen_at;
  run(db, "UPDATE screens SET version_seq = ?, device_seqs = ?, aliases = ?, roles = ?, first_seen_at = ? WHERE project_id = ? AND id = ?", versionSeq ?? 0, toJson(deviceSeqs), toJson(aliases), roles ?? null, firstSeen, projectId, into);
  const comments = repoint(db, projectId, "comments", ids, into);
  repointEdges(db, projectId, ids, into);
  run(db, "DELETE FROM screens WHERE project_id = ? AND id = ?", projectId, memberId);
  return { shots: shots.length, comments };
}

/**
 * Versions `into` already has under `key` (the merged flow ran before the merge) move up by `count`, so the moved
 * history keeps its numbers before them and the newest capture stays the highest version. How far they moved (0: none).
 */
function makeRoom(db: DatabaseSync, projectId: string, into: string, key: string, count: number): number {
  const existing = all<{ id: string; version: number }>(db, "SELECT id, version FROM shots WHERE project_id = ? AND screen_id = ? AND device = ? AND version IS NOT NULL ORDER BY version DESC", projectId, into, key);
  if (existing.length === 0 || count === 0) return 0;
  // From the highest down, so no two shots ever hold one number.
  for (const s of existing) run(db, "UPDATE shots SET version = ? WHERE id = ?", s.version + count, s.id);
  return count;
}

/** Rows of `table` on any of `ids` now on `to`; how many moved. */
function repoint(db: DatabaseSync, projectId: string, table: "shots" | "comments", ids: string[], to: string): number {
  const result = db.prepare(`UPDATE ${table} SET screen_id = ? WHERE project_id = ? AND screen_id IN (SELECT value FROM json_each(?))`).run(to, projectId, toJson(ids));
  return Number(result.changes);
}

/** Arrows from or to `ids` now from or to `to`; one that would duplicate another, or loop on `to`, goes. */
function repointEdges(db: DatabaseSync, projectId: string, ids: string[], to: string): void {
  const list = toJson(ids);
  run(db, "UPDATE OR IGNORE edges SET from_screen = ? WHERE project_id = ? AND from_screen IN (SELECT value FROM json_each(?))", to, projectId, list);
  run(db, "UPDATE OR IGNORE edges SET to_screen = ? WHERE project_id = ? AND to_screen IN (SELECT value FROM json_each(?))", to, projectId, list);
  run(db, "DELETE FROM edges WHERE project_id = ? AND (from_screen IN (SELECT value FROM json_each(?)) OR to_screen IN (SELECT value FROM json_each(?)))", projectId, list, list);
  run(db, "DELETE FROM edges WHERE project_id = ? AND from_screen = ? AND to_screen = ?", projectId, to, to);
}
