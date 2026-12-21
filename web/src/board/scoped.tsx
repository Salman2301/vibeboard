// Board nodes that re-render only for what they show. The board's context changes with every comment, thread and run;
// hundreds of cards read it. A scoped node names the parts it depends on and keeps the context it had while they are the
// same, so one new comment draws one card again instead of all of them.
import { createElement, memo, useRef, type ComponentType, type ReactElement } from "react";
import type { Comment } from "../../../src/shared/types";
import { sameList } from "../state/share";
import { BoardContext, useBoardCtx, type BoardCtx } from "./context";
import { isUnread, latestTask } from "./model";

/** What every node depends on: who looks, at which page, and what may be done there. */
const pageParts = (ctx: BoardCtx): unknown[] => [ctx.slug, ctx.owner, ctx.canComment, ctx.readOnly, ctx.page, ctx.canMove, ctx.canCapture, ctx.board.project, ctx.board.roles];

/**
 * What a text depends on besides itself: its mentions look screens, apps and threads up. (The actions of the context
 * are stable: BoardPage.)
 */
export const textParts = (ctx: BoardCtx, text: string): unknown[] => (/[@#]/.test(text) ? [ctx.screens, ctx.apps, ctx.tasksByNumber] : []);

/** What a comment's pin, note or row depends on: the comment, its latest thread and whether it was read. */
export const commentParts = (ctx: BoardCtx, c: Comment): unknown[] => [c, latestTask(c, ctx.tasks), isUnread(c)];

/**
 * `View`, drawn again only when its props or `parts` change. `parts` must name everything in the context the view and
 * the components inside it draw.
 */
export function scoped<P extends object>(View: ComponentType<P>, parts: (ctx: BoardCtx, props: P) => unknown[]): ComponentType<P> {
  const Inner = memo(View) as unknown as ComponentType<P>;
  function Scoped(props: P): ReactElement {
    const ctx = useBoardCtx();
    const now = [...pageParts(ctx), ...parts(ctx, props)];
    const kept = useRef<{ ctx: BoardCtx; parts: unknown[] } | null>(null);
    if (!kept.current || !sameList(kept.current.parts, now)) kept.current = { ctx, parts: now };
    return <BoardContext.Provider value={kept.current.ctx}>{createElement(Inner, props)}</BoardContext.Provider>;
  }
  Scoped.displayName = `Scoped(${View.displayName ?? View.name})`;
  return memo(Scoped) as unknown as ComponentType<P>;
}
