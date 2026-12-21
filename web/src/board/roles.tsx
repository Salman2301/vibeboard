// Role bands on explore boards: within an app section, lanes are grouped by the sign-in role their
// flow uses ("Public" when it signs in as nobody), in the setup's role order (Board.roles). Here: the
// band helpers layout.ts uses, the band header node, and the role filter chips of the top bar (?role=).
import type { Node as RFNode, NodeProps } from "@xyflow/react";
import type { AppInfo, Board, Flow } from "../../../src/shared/types";
import { setQuery } from "../router";
import { Button, Icon, cx, plural } from "../ui";
import { useBoardCtx } from "./context";
import { scoped } from "./scoped";
import { PUBLIC_ROLE, roleTitle } from "./roleNames";

export { PUBLIC_ROLE, roleTitle };

export interface RoleBand {
  id: string;
  title: string;
  public: boolean;
}

export interface BoardBands {
  /** Every band, in order: the board's roles, then roles only flows or the frontier name. */
  all: RoleBand[];
  /** Band order: role id → index in `all`. */
  rank: Map<string, number>;
  /** The bands that have lanes or frontier items on this board, in order (the role filter's chips). */
  used: RoleBand[];
  /** Draw band headers: some lane or frontier item is signed in (a board of public lanes stays as it was). */
  banded: boolean;
}

/** The band a lane goes in: the first of its flow's roles in band order; public when it signs in as nobody. */
export function laneRole(flow: Pick<Flow, "roles">, rank: ReadonlyMap<string, number>): string {
  let best: string | null = null;
  for (const id of flow.roles) if (best === null || (rank.get(id) ?? Infinity) < (rank.get(best) ?? Infinity)) best = id;
  return best ?? PUBLIC_ROLE;
}

/** The role bands of a board. Public comes first unless the board's roles place it. */
export function boardBands(board: Board): BoardBands {
  const all: RoleBand[] = (board.roles ?? []).map((r) => ({ id: r.id, title: r.title || roleTitle(r.id), public: r.public || r.id === PUBLIC_ROLE }));
  const seen = new Set(all.map((r) => r.id));
  if (!seen.has(PUBLIC_ROLE)) {
    all.unshift({ id: PUBLIC_ROLE, title: "Public", public: true });
    seen.add(PUBLIC_ROLE);
  }
  const add = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    all.push({ id, title: roleTitle(id), public: false });
  };
  for (const sec of board.sections) for (const lane of sec.lanes) lane.flow.roles.forEach(add);
  for (const item of board.frontier ?? []) add(item.role);
  const rank = new Map(all.map((r, i) => [r.id, i]));
  const usedIds = new Set<string>();
  for (const sec of board.sections) for (const lane of sec.lanes) usedIds.add(laneRole(lane.flow, rank));
  for (const item of board.frontier ?? []) usedIds.add(item.role);
  const used = all.filter((r) => usedIds.has(r.id));
  return { all, rank, used, banded: used.some((r) => !r.public) };
}

// ---------------------------------------------------------------- band header node

export interface BandData extends Record<string, unknown> {
  app: AppInfo;
  band: RoleBand;
  flows: number;
  screens: number;
  /** Some lane of the band waits for this role's sign-in. */
  needsSignIn: boolean;
  width: number;
  height: number;
}

export type BandNode = RFNode<BandData, "band">;

function BandNodeView({ data }: NodeProps<BandNode>) {
  const ctx = useBoardCtx();
  const { band, flows, screens, needsSignIn, width, height } = data;
  return (
    <div className={cx("role-band", band.public && "role-band--public")} style={{ width, height }}>
      <span className="role-band__tag">
        <Icon name={band.public ? "globe" : "user"} size={13} />
        {band.public ? "Signed out" : "Signed in"}
      </span>
      <h3 className="role-band__title">{band.title}</h3>
      <span className="role-band__sub">{flows ? `${plural(flows, "flow")} · ${plural(screens, "screen")}` : "No flows yet"}</span>
      {needsSignIn && ctx.owner && !ctx.readOnly && (
        <span className="role-band__actions nodrag nopan">
          <Button size="sm" variant="secondary" icon="users" onClick={() => ctx.openAccounts()}>
            Add sign-in
          </Button>
        </span>
      )}
    </div>
  );
}

export const BandNodeComponent = scoped(BandNodeView, () => []);

// ---------------------------------------------------------------- role filter (top bar)

/**
 * Chips that narrow the board to one role band (?role=): pressing the pressed chip again shows every
 * role. Nothing when the board has a single band.
 */
export function RoleFilter({ bands, value }: { bands: RoleBand[]; value: string | null }) {
  if (bands.length < 2) return null;
  return (
    <div className={cx("role-filter", value && "role-filter--on")} role="group" aria-label="Show the lanes of one role">
      {bands.map((b) => {
        const on = value === b.id;
        return (
          <button key={b.id} type="button" className={cx("role-filter__chip", on && "is-on")} aria-pressed={on} onClick={() => setQuery({ role: on ? null : b.id })} title={on ? "Show every role" : `Show only the ${b.title} lanes`}>
            <Icon name={b.public ? "globe" : "user"} size={12} />
            {b.title}
            {on && <Icon name="x" size={11} className="role-filter__clear" />}
          </button>
        );
      })}
    </div>
  );
}
