// Frontier lanes on the base explore page: after the last lane of each (app, role) band, a dashed "Not
// explored yet · n" lane with up to 8 frontier cards (pages known but not captured), "+n more" and
// Continue exploring, which launches a budgeted explore with the band's top open items.
import { memo, useState } from "react";
import type { Node as RFNode, NodeProps } from "@xyflow/react";
import type { AppInfo, Board, FrontierItem } from "../../../src/shared/types";
import { api } from "../api";
import { action } from "../state";
import { Badge, Button, Icon, IconButton, Popover, cx, plural } from "../ui";
import { useBoardCtx } from "./context";
import { boardBands } from "./roles";
import { useBudget, useExplore } from "./TopControls";

/** Cards drawn per frontier lane; the rest sit behind "+n more". */
export const FRONTIER_CARDS = 8;
export const FRONTIER_CARD_W = 236;
const CARD_GAP = 16;
/** Keep in sync with .frontier-lane in board.css. */
export const FRONTIER_LANE_H = 236;

export interface FrontierData extends Record<string, unknown> {
  app: AppInfo;
  /** Role id of the band, "public" when signed out. */
  role: string;
  roleTitle: string;
  /** Every item of the band: open ones by priority, then queued ones (an explore task took them). */
  items: FrontierItem[];
  /** Open items of the band ("Not explored yet · n"). */
  total: number;
  width: number;
  height: number;
  /** Where the cards start (board px from the lane's left: the screens' first column). */
  cardsX: number;
}

export type FrontierNode = RFNode<FrontierData, "frontier">;

/** The key of an (app, role) band in frontierBands. */
export const frontierKey = (app: string, role: string): string => `${app}\u0000${role}`;

const byPriority = (a: FrontierItem, b: FrontierItem) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt);

/** A page board's open and queued frontier items per (app, role) band (frontierKey), open first. */
export function frontierBands(board: Board): Map<string, FrontierItem[]> {
  const out = new Map<string, FrontierItem[]>();
  const items = (board.frontier ?? []).filter((i) => i.state === "open" || i.state === "queued");
  for (const i of [...items.filter((i) => i.state === "open").sort(byPriority), ...items.filter((i) => i.state === "queued").sort(byPriority)]) {
    const k = frontierKey(i.app, i.role);
    out.set(k, [...(out.get(k) ?? []), i]);
  }
  return out;
}

/** The (app, role) of a frontierBands key. */
export function frontierBandOf(key: string): { app: string; role: string } {
  const [app, role] = key.split("\u0000");
  return { app, role };
}

/** The board width a frontier lane of `items` needs (its cards and the "+n more" card after the lanes' head). */
export function frontierLaneWidth(items: number, cardsX: number): number {
  const cards = Math.min(items, FRONTIER_CARDS) + (items > FRONTIER_CARDS ? 1 : 0);
  return cardsX + cards * (FRONTIER_CARD_W + CARD_GAP) + CARD_GAP;
}

/**
 * The frontier lanes of a page board, each placed where `place` puts its (app, role) band (null: not
 * drawn, e.g. a hidden section or a filtered-out role).
 */
export function frontierNodes(board: Board, place: (app: string, role: string) => { x: number; y: number } | null, opts: { width: number; cardsX: number }): FrontierNode[] {
  const apps = new Map(board.sections.map((s) => [s.app.id, s.app]));
  const titles = new Map(boardBands(board).all.map((b) => [b.id, b.title]));
  const nodes: FrontierNode[] = [];
  for (const [key, items] of frontierBands(board)) {
    const { app, role } = frontierBandOf(key);
    const info = apps.get(app);
    const at = info ? place(app, role) : null;
    if (!info || !at) continue;
    nodes.push({
      id: `frontier:${app}:${role}`,
      type: "frontier",
      position: at,
      data: { app: info, role, roleTitle: titles.get(role) ?? role, items, total: items.filter((i) => i.state === "open").length, width: opts.width, height: FRONTIER_LANE_H, cardsX: opts.cardsX },
      draggable: false,
      selectable: false,
      zIndex: 1,
      width: opts.width,
      height: FRONTIER_LANE_H,
    });
  }
  return nodes;
}

// ---------------------------------------------------------------- view

const SOURCE_LABEL: Record<FrontierItem["source"], string> = { init: "From setup", agent: "Found by T3", link: "Linked", owner: "Added by you" };

function useDismiss() {
  const ctx = useBoardCtx();
  return (item: FrontierItem) => void action(() => api.updateFrontier(ctx.slug, item.id, { state: "dismissed" }), { success: `“${item.title}” dismissed` });
}

function FrontierCard({ item }: { item: FrontierItem }) {
  const ctx = useBoardCtx();
  const dismiss = useDismiss();
  const from = item.fromScreen ? ctx.screens.get(item.fromScreen) : null;
  const task = item.state === "queued" && item.taskId ? ctx.tasks[item.taskId] : null;
  return (
    <li className={cx("frontier-card", item.state === "queued" && "frontier-card--queued")} style={{ width: FRONTIER_CARD_W }}>
      <div className="frontier-card__top">
        <span className="frontier-card__title" title={item.title}>
          {item.title}
        </span>
        {ctx.owner && item.state === "open" && <IconButton icon="x" label={`Dismiss ${item.title}`} size="sm" className="frontier-card__dismiss nodrag nopan" onClick={() => dismiss(item)} />}
      </div>
      <code className="frontier-card__route" title={item.route}>
        {item.route}
      </code>
      {item.reason && <p className="frontier-card__reason">{item.reason}</p>}
      <div className="frontier-card__meta">
        {item.state === "queued" ? (
          <Badge tone="agent" icon="compass" live>
            {task ? `Thread #${task.number} is on it` : "Queued"}
          </Badge>
        ) : (
          <span>{SOURCE_LABEL[item.source]}</span>
        )}
        {from && (
          <button type="button" className="frontier-card__from nodrag nopan" onClick={() => ctx.flyToScreen(from.id)} title={`Go to ${from.title}`}>
            from {from.title}
          </button>
        )}
      </div>
    </li>
  );
}

function MoreCard({ items }: { items: FrontierItem[] }) {
  const ctx = useBoardCtx();
  const dismiss = useDismiss();
  return (
    <li className="frontier-card frontier-card--more" style={{ width: FRONTIER_CARD_W }}>
      <Popover
        placement="bottom-start"
        width={340}
        maxHeight="min(60vh, 480px)"
        title={`${plural(items.length, "more page")} not explored yet`}
        showTitle
        trigger={(p) => (
          <button {...p} type="button" className="frontier-card__more nodrag nopan">
            +{items.length} more
          </button>
        )}
      >
        <ul className="frontier-more">
          {items.map((i) => (
            <li key={i.id} className="frontier-more__item">
              <span className="frontier-more__text">
                <span className="frontier-more__title">{i.title}</span>
                <code className="frontier-more__route">{i.route}</code>
              </span>
              {i.state === "queued" ? <Badge tone="agent">Queued</Badge> : ctx.owner && <IconButton icon="x" label={`Dismiss ${i.title}`} size="sm" onClick={() => dismiss(i)} />}
            </li>
          ))}
        </ul>
      </Popover>
    </li>
  );
}

export function FrontierNodeView({ data }: NodeProps<FrontierNode>) {
  const ctx = useBoardCtx();
  const launch = useExplore();
  const budget = useBudget();
  const [busy, setBusy] = useState(false);
  const { app, role, roleTitle, items, total, width, height, cardsX } = data;
  const page = ctx.page;
  const open = items.filter((i) => i.state === "open");
  const queued = items.length - open.length;
  const shown = items.slice(0, FRONTIER_CARDS);
  const rest = items.slice(FRONTIER_CARDS);

  // The band's top open items, as many as the budget: they become queued for the task.
  const explore = async () => {
    setBusy(true);
    await launch({ roles: [role], frontierIds: open.slice(0, budget).map((i) => i.id), what: `${roleTitle} · ${app.title}` });
    setBusy(false);
  };

  return (
    <div className="frontier-lane" style={{ width, height }}>
      <div className="frontier-lane__head">
        <div className="lane__eyebrow">
          <Icon name="compass" size={12} />
          <span>
            {roleTitle} · {app.title}
          </span>
        </div>
        <h3 className="frontier-lane__title">
          Not explored yet <span className="frontier-lane__n">· {total}</span>
        </h3>
        {queued > 0 && <span className="frontier-lane__queued">{plural(queued, "page")} queued for T3</span>}
        {ctx.owner && page?.base && (
          <div className="frontier-lane__actions nodrag nopan">
            <Button size="sm" variant="primary" icon="compass" loading={busy} disabled={!total} onClick={() => void explore()} title={`Explore the top ${Math.min(budget, total)} of these with T3: up to ${plural(budget, "new screen")}`}>
              Continue exploring
            </Button>
            <span className="frontier-lane__budget">Up to {budget} new screens</span>
          </div>
        )}
      </div>
      <ul className="frontier-lane__cards" style={{ left: cardsX }} aria-label={`${roleTitle} pages of ${app.title} not explored yet`}>
        {shown.map((i) => (
          <FrontierCard key={i.id} item={i} />
        ))}
        {rest.length > 0 && <MoreCard items={rest} />}
      </ul>
    </div>
  );
}

/** Registered in nodes.tsx's nodeTypes. */
export const FrontierNodeComponent = memo(FrontierNodeView);
