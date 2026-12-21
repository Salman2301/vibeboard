// Images on the design canvas: the I tool's file picker, pasted and dropped image files. Each file is uploaded as a
// project attachment (the same API the board uses for comment images) and becomes an image node sized to the
// picture (at most 480px wide, and never wider than the box it lands in).
import { newDesignId, toPx, type DesignNode } from "../../../src/shared/design";
import { api } from "../api";
import { toast } from "../ui";
import { worldRect } from "./dom";
import { insertNodes, setTool } from "./ops";
import { getDesign } from "./store";

const MAX_BYTES = 20 * 1024 * 1024;

/** Upload image files and insert them (at a world point, or where insertNodes puts new nodes). */
export async function insertImageFiles(files: File[], at?: { x: number; y: number }, parentId?: string): Promise<string[]> {
  const slug = getDesign().slug;
  if (!slug || getDesign().readOnly) return [];
  const images = files.filter((f) => f.type.startsWith("image/"));
  if (!images.length) return [];
  const nodes: DesignNode[] = [];
  for (const file of images) {
    if (file.size > MAX_BYTES) {
      toast({ title: `${file.name} is too large`, body: "Images up to 20 MB.", tone: "error" });
      continue;
    }
    try {
      const att = await api.uploadAttachment(slug, file);
      const size = await naturalSize(att.url, att.width, att.height);
      nodes.push({ id: newDesignId("n"), type: "image", name: file.name.replace(/\.[a-z0-9]+$/i, "") || "Image", tag: "img", src: att.url, alt: "", style: { width: toPx(size.w), height: toPx(size.h), objectFit: "cover" } });
    } catch (e) {
      toast({ title: "Couldn't upload the image", body: (e as Error).message, tone: "error" });
    }
  }
  if (!nodes.length) return [];
  // Fit the box it lands in.
  const target = parentId ? worldRect(parentId) : null;
  const maxW = Math.min(480, target ? target.w : 480);
  for (const n of nodes) {
    const w = parseFloat(n.style.width ?? "0");
    const h = parseFloat(n.style.height ?? "0");
    if (w > maxW) {
      n.style.width = toPx(Math.round(maxW));
      n.style.height = toPx(Math.round((h * maxW) / w));
    }
  }
  return insertNodes(nodes, { at, parentId });
}

function naturalSize(url: string, w: number | null, h: number | null): Promise<{ w: number; h: number }> {
  if (w && h) return Promise.resolve({ w, h });
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth || 240, h: img.naturalHeight || 160 });
    img.onerror = () => resolve({ w: 240, h: 160 });
    img.src = url;
  });
}

/** The I tool: pick image files from disk and insert them. */
export function pickImage(): void {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.multiple = true;
  input.onchange = () => {
    const files = [...(input.files ?? [])];
    setTool("move");
    if (files.length) void insertImageFiles(files);
  };
  input.click();
}
