// The board menu (docs/plans/design-system-and-menus.md, decision 7): right-click the empty whiteboard (or a lane's
// background) to add an image, a text block, a sticky or a label where you clicked, paste, annotate (draw), write a board note,
// recapture everything or fit the board. What is offered comes from menus.ts boardActions; guests get Comment here
// (when their link may comment) and Fit. Rendered once per board by BoardMenuHost, at the pointer.
import { useContext, useId, useState, type MouseEvent as ReactMouseEvent } from "react";
import { create } from "zustand";
import { MenuList, PopoverPanel, Portal, type IconName, type MenuItem } from "../ui";
import { setAnnotate } from "./Annotate";
import { addTextItem, pasteFromClipboard, pickImage } from "./BoardItems";
import { BoardContext } from "./context";
import { boardActions, type BoardAction } from "./menus";
import "./screenmenu.css";

interface OpenBoardMenu {
  seq: number;
  /** The pointer (viewport px) and the board point under it (board px). */
  x: number;
  y: number;
  at: { x: number; y: number };
}

const useBoardMenu = create<{ menu: OpenBoardMenu | null }>()(() => ({ menu: null }));
let seq = 0;

/** onContextMenu of the board's background: the board menu at the pointer, for the board point `at`. */
export function openBoardMenu(event: ReactMouseEvent | MouseEvent, at: { x: number; y: number }): void {
  event.preventDefault();
  useBoardMenu.setState({ menu: { seq: ++seq, x: event.clientX, y: event.clientY, at } });
}

const LABELS: Record<BoardAction, { label: string; icon: IconName; hint?: string }> = {
  image: { label: "Add image…", icon: "image", hint: "upload" },
  text: { label: "Add text", icon: "pen" },
  sticky: { label: "Add sticky", icon: "square" },
  label: { label: "Add label", icon: "flag" },
  paste: { label: "Paste", icon: "copy", hint: "an image or text" },
  annotate: { label: "Annotate", icon: "pen", hint: "D" },
  note: { label: "Comment here", icon: "comment", hint: "a board note" },
  "recapture-all": { label: "Recapture all screens", icon: "refresh" },
  fit: { label: "Fit the board", icon: "maximize", hint: "F" },
};

export function BoardMenuHost() {
  const menu = useBoardMenu((s) => s.menu);
  return menu ? <BoardMenuPanel key={menu.seq} menu={menu} /> : null;
}

function BoardMenuPanel({ menu }: { menu: OpenBoardMenu }) {
  const ctx = useContext(BoardContext);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const id = useId();
  const close = () => useBoardMenu.setState((s) => (s.menu?.seq === menu.seq ? { menu: null } : s));
  if (!ctx) return null;
  const at = menu.at;
  const run: Record<BoardAction, () => void> = {
    image: () => pickImage(ctx.slug, at),
    text: () => void addTextItem(ctx.slug, "text", at),
    sticky: () => void addTextItem(ctx.slug, "sticky", at),
    label: () => void addTextItem(ctx.slug, "label", at),
    paste: () => void pasteFromClipboard(ctx.slug, at),
    annotate: () => setAnnotate(true),
    note: () => ctx.startNote(at),
    "recapture-all": () => ctx.recapture({}),
    fit: () => ctx.fit(),
  };
  const items: MenuItem[] = boardActions({ owner: ctx.owner, canComment: ctx.canComment, readOnly: ctx.readOnly, work: ctx.page?.kind === "work", canCapture: ctx.canCapture }).map((a, i) =>
    a === "|"
      ? { type: "separator", id: `sep${i}` }
      : {
          id: a,
          icon: LABELS[a].icon,
          label: LABELS[a].label,
          hint: LABELS[a].hint,
          onSelect: () => {
            close();
            run[a]();
          },
        },
  );
  return (
    <>
      <Portal>
        <span ref={setAnchor} className="screen-menu__anchor" style={{ left: menu.x, top: menu.y }} aria-hidden="true" />
      </Portal>
      <PopoverPanel open={!!anchor} anchor={anchor} onClose={close} placement="bottom-start" title="Board menu" width={260} className="menu screen-menu" role="menu" id={id} autoFocus>
        <MenuList items={items} label="Board menu" />
      </PopoverPanel>
    </>
  );
}
