// Code (docs/plans/design-canvas.md, "Code"): the selected layer or frame as HTML, the same export Build hands to the
// coding agent (nodeToHtml / frameToHtml of src/shared/design-html.ts): inline styles, the design's data-* notes, icons
// as inline svg. A frame can also show its whole page (doctype, fonts, the CSS reset). Copy, and Open in a new tab
// (the daemon's HTML route, which serves the page with a strict CSP).
import { useMemo, useState } from "react";
import { frameToHtml, nodeToHtml } from "../../../../src/shared/design-html";
import { api } from "../../api";
import { Button, CodeBlock, Dialog, EmptyState, Segmented, useIsPhone } from "../../ui";
import { frameOf, nodeById } from "../ops";
import { useDesign } from "../store";

type View = "element" | "page";

export function CodeOverlay({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const slug = useDesign((s) => s.slug);
  // Re-read on every document change: the code follows edits made while it is open.
  useDesign((s) => s.frames);
  const node = nodeById(nodeId);
  const frame = frameOf(nodeId);
  const isFrame = !!frame && frame.id === nodeId;
  const [view, setView] = useState<View>("element");
  const phone = useIsPhone();
  const code = useMemo(() => {
    if (!node || !frame) return "";
    if (isFrame) return frameToHtml(frame, { document: view === "page" });
    return nodeToHtml(node);
  }, [node, frame, isFrame, view]);
  const name = isFrame ? frame!.name : (node?.name ?? "Layer");
  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      icon="code"
      title={`Code: ${name}`}
      description={isFrame ? "The frame as HTML, as Build hands it to the coding agent." : "This layer as HTML, with its inline styles."}
      footer={
        node && frame && slug ? (
          <>
            {isFrame && !phone && (
              <Segmented<View>
                label="What to show"
                size="sm"
                value={view}
                onChange={setView}
                className="dz-code__view"
                items={[
                  { id: "element", label: "Element" },
                  { id: "page", label: "Whole page" },
                ]}
              />
            )}
            <Button variant="ghost" icon="external" onClick={() => window.open(api.designFrameHtmlUrl(slug, frame.id), "_blank", "noopener,noreferrer")}>
              Open in a new tab
            </Button>
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </>
        ) : undefined
      }
    >
      {node && frame ? (
        <CodeBlock code={code} language="html" maxHeight="min(60vh, 560px)" className="dz-code" />
      ) : (
        <EmptyState size="compact" icon="code" title="This layer is gone">
          It was deleted while the code was open.
        </EmptyState>
      )}
    </Dialog>
  );
}
