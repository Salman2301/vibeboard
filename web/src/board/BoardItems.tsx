// Board items on the canvas (docs/plans/design-system-and-menus.md, decision 8): images, text blocks, stickies and
// labels the owner put on the whiteboard. The owner drags them (BoardPage.moveNode saves), double-clicks to edit the
// text, resizes images from the corner and picks a colour. A click selects an item (its toolbar stays shown, touch
// included); it is deleted after a confirmation from its toolbar, its right-click menu or Delete/Backspace while
// selected. BoardItemsHost (once per board) holds that menu, the confirmation and the keys. Guests see items as they
// are. Also the helpers the board menu and paste use to add one at a board point.
import { useContext, useEffect, useId, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { NodeProps } from "@xyflow/react";
import { useStoreApi } from "@xyflow/react";
import { create } from "zustand";
import { BOARD_ITEM_COLORS, type BoardItem, type BoardItemColor, type BoardItemKind } from "../../../src/shared/types";
import { ApiError, api } from "../api";
import { useShortcut } from "../shell/shortcuts";
import { action } from "../state";
import { ConfirmDialog, IconButton, MenuList, PopoverPanel, Portal, cx, isMac, toast, type IconName, type MenuItem } from "../ui";
import { BoardContext, useBoardCtx } from "./context";
import { kept } from "./itemNodes";
import { scoped } from "./scoped";
import { deleteItemTitle, itemActions, itemNoun, type ItemAction } from "./itemActions";
import { addItemLocally, boardItemOf, patchItemLocally, removeItemLocally, restoreItemLocally } from "./itemsStore";
import type { BoardNode, ItemNode as ItemNodeT } from "./layout";
import { centredAt, imageItemSize, resizeKeepingRatio, textItemSize } from "./menus";
import { useNodeDrag } from "./useNodeDrag";
import "./items.css";
import "./screenmenu.css";

/** The item whose text is being edited (a new text item opens in it). */
const useEditing = create<{ id: string | null }>()(() => ({ id: null }));

/** The owner's selected item, the item whose right-click menu is open, and the item asked about before deleting. */
const useItemUi = create<{ selected: string | null; menu: { seq: number; x: number; y: number; id: string } | null; confirm: BoardItem | null }>()(() => ({ selected: null, menu: null, confirm: null }));
let menuSeq = 0;

/** Ask (a dialog) before deleting `item`; BoardItemsHost deletes it on yes. */
export function askDeleteItem(item: BoardItem): void {
  useItemUi.setState({ confirm: item, menu: null });
}

/** Delete at once on the board, then on the server; put it back if the server says no (gone already is fine). */
async function deleteItem(slug: string, item: BoardItem): Promise<void> {
  removeItemLocally(slug, item.id);
  if (useItemUi.getState().selected === item.id) useItemUi.setState({ selected: null });
  if (useEditing.getState().id === item.id) useEditing.setState({ id: null });
  try {
    await api.deleteBoardItem(slug, item.id);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return;
    toast.error(`Couldn't delete the ${itemNoun(item.kind)}`, err);
    restoreItemLocally(slug, item);
  }
}

const itemNodeOf = new WeakMap<BoardItem, ItemNodeT>();

/** The canvas nodes of the board items (above lanes, below the floating panels). */
export function itemNodes(items: readonly BoardItem[]): BoardNode[] {
  return items.map((item) => kept(itemNodeOf, item, () => ({
    id: `item:${item.id}`,
    type: "item" as const,
    position: { x: item.x, y: item.y },
    data: { item },
    draggable: false,
    selectable: false,
    zIndex: item.kind === "image" ? 1 : 3,
    // Every kind gets its saved box, like the board's other nodes. The board rebuilds its nodes from the layout, so a
    // size the canvas measured does not stick: a node without width and height would stay hidden. A text or label
    // item's box comes from its text (textItemSize), and longer text simply overflows it.
    width: item.w,
    height: item.h,
  })));
}

// ---------------------------------------------------------------- adding

/** A text, sticky or label item centred on `p`, opened for editing. */
export async function addTextItem(slug: string, kind: Extract<BoardItemKind, "text" | "sticky" | "label">, p: { x: number; y: number }, text = ""): Promise<void> {
  const size = textItemSize(kind, text || (kind === "label" ? "Label" : "A note"));
  const item = await action(() => api.createBoardItem(slug, { kind, ...centredAt(p, size), ...size, text, color: kind === "text" ? "gray" : "yellow" }), { error: "Couldn't add it to the board" });
  if (!item) return;
  addItemLocally(slug, item);
  if (!text) useEditing.setState({ id: item.id });
}

/** Upload an image and put it on the board centred on `p` (scaled down to fit 640 px). */
export async function addImageItem(slug: string, file: File, p: { x: number; y: number }): Promise<void> {
  if (!file.type.startsWith("image/")) {
    toast.error("Only images go on the board", "PNG, JPEG, WebP or GIF.");
    return;
  }
  const att = await action(() => api.uploadAttachment(slug, file), { error: "Couldn't upload the image" });
  if (!att) return;
  const size = imageItemSize(att.width, att.height);
  const item = await action(() => api.createBoardItem(slug, { kind: "image", ...centredAt(p, size), ...size, attachmentId: att.id }), { error: "Couldn't add the image to the board" });
  if (item) addItemLocally(slug, item);
}

/** Pick an image file and add it at `p`. */
export function pickImage(slug: string, p: { x: number; y: number }): void {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/png,image/jpeg,image/webp,image/gif";
  input.onchange = () => {
    const file = input.files?.[0];
    if (file) void addImageItem(slug, file, p);
  };
  input.click();
}

/** Whatever a paste carries (an image first, else its text) onto the board at `p`. */
export async function pasteData(slug: string, data: DataTransfer, p: { x: number; y: number }): Promise<boolean> {
  const image = [...data.files].find((f) => f.type.startsWith("image/"));
  if (image) {
    await addImageItem(slug, image, p);
    return true;
  }
  const text = data.getData("text/plain").trim();
  if (text) {
    await addTextItem(slug, "text", p, text.slice(0, 4000));
    return true;
  }
  return false;
}

/** The board menu's Paste: the async clipboard (asks the browser's permission); says how to paste when it can't. */
export async function pasteFromClipboard(slug: string, p: { x: number; y: number }): Promise<void> {
  try {
    if (navigator.clipboard?.read) {
      for (const entry of await navigator.clipboard.read()) {
        const type = entry.types.find((t) => t.startsWith("image/"));
        if (type) {
          const blob = await entry.getType(type);
          await addImageItem(slug, new File([blob], `pasted.${type.split("/")[1] ?? "png"}`, { type }), p);
          return;
        }
      }
    }
    const text = (await navigator.clipboard.readText()).trim();
    if (text) return void (await addTextItem(slug, "text", p, text.slice(0, 4000)));
    toast.info("The clipboard is empty", "Copy an image or some text first.");
  } catch {
    toast.info("The browser didn't hand over the clipboard", "Press ⌘V (Ctrl+V) on the board to paste instead.");
  }
}

// ---------------------------------------------------------------- the node

function ItemNodeView({ id, data }: NodeProps<ItemNodeT>) {
  const ctx = useBoardCtx();
  const { item } = data;
  const editable = ctx.owner && !ctx.readOnly;
  const editing = useEditing((s) => s.id === item.id);
  const selected = useItemUi((s) => s.selected === item.id);
  const drag = useNodeDrag(id, editable && !editing, () => useItemUi.setState({ selected: item.id }));
  const save = (patch: Partial<Pick<BoardItem, "text" | "color" | "w" | "h">>) => {
    patchItemLocally(ctx.slug, item.id, patch);
    void action(() => api.updateBoardItem(ctx.slug, item.id, patch), { error: "Couldn't save the change" });
  };
  const label = item.kind === "image" ? `Image ${item.attachment?.name ?? ""}`.trim() : `${item.kind === "sticky" ? "Sticky" : item.kind === "label" ? "Label" : "Text"}: ${item.text.slice(0, 80) || "empty"}`;
  return (
    <div
      className={cx("board-item", `board-item--${item.kind}`, `board-item--${item.color}`, editable && "is-editable", editing && "is-editing", selected && editable && "is-selected", "nopan")}
      style={{ width: item.w, height: item.kind === "image" || item.kind === "sticky" ? item.h : undefined }}
      data-board-item={item.id}
      onPointerDown={editable && !editing ? drag : undefined}
      onDoubleClick={editable && item.kind !== "image" ? () => useEditing.setState({ id: item.id }) : undefined}
      // The owner gets the item's menu; others (and the text being written) the browser's own, not the board's.
      onContextMenu={(e) => {
        e.stopPropagation();
        if (editable && !editing) openItemMenu(e, item);
      }}
      aria-label={label}
      role="group"
    >
      {item.kind === "image" ? (
        item.attachment ? <img className="board-item__img" src={item.attachment.url} alt={item.attachment.name} draggable={false} loading="lazy" decoding="async" /> : <span className="board-item__missing">Image missing</span>
      ) : editing ? (
        <ItemEditor item={item} onDone={(text) => (useEditing.setState({ id: null }), text !== null && text !== item.text && save({ text }))} />
      ) : (
        <div className="board-item__text">{item.text || (editable ? <span className="board-item__placeholder">Double-click to write</span> : null)}</div>
      )}
      {editable && !editing && (
        <div className="board-item__tools nodrag" onPointerDown={(e) => e.stopPropagation()}>
          {item.kind !== "image" &&
            BOARD_ITEM_COLORS.map((c) => (
              <button key={c} type="button" className={cx("board-item__swatch", `board-item--${c}`, c === item.color && "is-on")} title={c} aria-label={`Colour: ${c}`} aria-pressed={c === item.color} onClick={() => save({ color: c as BoardItemColor })} />
            ))}
          {item.kind !== "image" && <IconButton icon="pen" label="Edit the text" size="sm" onClick={() => useEditing.setState({ id: item.id })} />}
          <IconButton icon="trash" label="Delete from the board" size="sm" onClick={() => askDeleteItem(item)} />
        </div>
      )}
      {editable && item.kind === "image" && <ResizeHandle item={item} onDone={(size) => save(size)} />}
    </div>
  );
}

function openItemMenu(event: ReactMouseEvent, item: BoardItem): void {
  event.preventDefault();
  useItemUi.setState({ selected: item.id, menu: { seq: ++menuSeq, x: event.clientX, y: event.clientY, id: item.id } });
}

const ACTION_LABELS: Record<ItemAction, { label: string; icon: IconName; hint?: string }> = {
  edit: { label: "Edit the text", icon: "pen" },
  "full-size": { label: "Open full size", icon: "external" },
  delete: { label: "Delete from the board…", icon: "trash", hint: isMac ? "⌫" : "Del" },
};

/**
 * Once per board (the owner's): the item menu at the pointer, the delete confirmation, Delete/Backspace on the
 * selected item, and a press anywhere else clearing the selection.
 */
export function BoardItemsHost({ shown }: { shown: boolean }) {
  const ctx = useContext(BoardContext);
  const { selected, menu, confirm } = useItemUi();
  // `shown`: the canvas shows the items (not on a work page or while comparing two commits).
  const editable = !!ctx && ctx.owner && !ctx.readOnly && shown;
  const slug = ctx?.slug ?? null;
  // The dialog's title keeps its item while it fades out.
  const lastKind = useRef<BoardItemKind>("text");
  if (confirm) lastKind.current = confirm.kind;
  // Another board, the board went read-only or its items left the canvas: nothing stays selected or asked about.
  useEffect(() => () => useItemUi.setState({ selected: null, menu: null, confirm: null }), [slug, editable]);
  useEffect(() => {
    if (!selected) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t?.closest?.(`[data-board-item="${CSS.escape(selected)}"]`) || t?.closest?.("[data-layer]")) return;
      useItemUi.setState({ selected: null });
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [selected]);
  const deleteSelected = () => {
    const item = slug && selected ? boardItemOf(slug, selected) : null;
    if (item && useEditing.getState().id !== item.id) askDeleteItem(item);
  };
  const keys = { description: "Delete the selected board item", group: "Board", enabled: editable && !!selected && !confirm };
  useShortcut("backspace", deleteSelected, keys);
  useShortcut("delete", deleteSelected, { ...keys, hidden: true });
  if (!ctx || !editable || !slug) return null;
  return (
    <>
      {menu && <ItemMenuPanel key={menu.seq} slug={slug} menu={menu} />}
      <ConfirmDialog
        open={!!confirm}
        onClose={() => useItemUi.setState({ confirm: null })}
        onConfirm={() => {
          const item = useItemUi.getState().confirm;
          useItemUi.setState({ confirm: null });
          if (item) void deleteItem(slug, item);
        }}
        title={deleteItemTitle(lastKind.current)}
        confirmLabel="Delete"
        danger
      >
        It goes for everyone who sees this board. Screens and comments are not touched.
      </ConfirmDialog>
    </>
  );
}

function ItemMenuPanel({ slug, menu }: { slug: string; menu: { seq: number; x: number; y: number; id: string } }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const id = useId();
  const close = () => useItemUi.setState((s) => (s.menu?.seq === menu.seq ? { menu: null } : s));
  const item = boardItemOf(slug, menu.id);
  if (!item) return null;
  const run: Record<ItemAction, () => void> = {
    edit: () => useEditing.setState({ id: item.id }),
    "full-size": () => item.attachment && window.open(item.attachment.url, "_blank", "noopener"),
    delete: () => askDeleteItem(item),
  };
  const items: MenuItem[] = itemActions({ kind: item.kind, editable: true, hasImage: !!item.attachment }).map((a, i) =>
    a === "|"
      ? { type: "separator", id: `sep${i}` }
      : {
          id: a,
          icon: ACTION_LABELS[a].icon,
          label: ACTION_LABELS[a].label,
          hint: ACTION_LABELS[a].hint,
          danger: a === "delete",
          onSelect: () => {
            close();
            run[a]();
          },
        },
  );
  const title = `${itemNoun(item.kind)[0].toUpperCase()}${itemNoun(item.kind).slice(1)} menu`;
  return (
    <>
      <Portal>
        <span ref={setAnchor} className="screen-menu__anchor" style={{ left: menu.x, top: menu.y }} aria-hidden="true" />
      </Portal>
      <PopoverPanel open={!!anchor} anchor={anchor} onClose={close} placement="bottom-start" title={title} width={240} className="menu screen-menu" role="menu" id={id} autoFocus>
        <MenuList items={items} label={title} />
      </PopoverPanel>
    </>
  );
}

function ItemEditor({ item, onDone }: { item: BoardItem; onDone: (text: string | null) => void }) {
  const [text, setText] = useState(item.text);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <textarea
      ref={ref}
      className="board-item__editor nodrag nowheel"
      value={text}
      maxLength={4000}
      aria-label="Text"
      onChange={(e) => setText(e.target.value)}
      onBlur={() => onDone(text)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") onDone(null);
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) onDone(text);
      }}
    />
  );
}

/** The image's corner: drag to resize (aspect ratio kept), saved on release. */
function ResizeHandle({ item, onDone }: { item: BoardItem; onDone: (size: { w: number; h: number }) => void }) {
  const store = useStoreApi();
  const ctx = useBoardCtx();
  const down = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const start = e.clientX;
    const zoom = store.getState().transform[2];
    let last = { w: item.w, h: item.h };
    const move = (ev: PointerEvent) => {
      last = resizeKeepingRatio(item, (ev.clientX - start) / zoom);
      patchItemLocally(ctx.slug, item.id, last);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (last.w !== item.w) onDone(last);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  return <span className="board-item__resize nodrag" onPointerDown={down} aria-hidden="true" />;
}

export const ItemNodeComponent = scoped(ItemNodeView, () => []);
