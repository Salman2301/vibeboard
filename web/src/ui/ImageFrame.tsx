// A screenshot, optionally inside a device frame: phone (rounded bezel) or browser chrome.
// Lazy-loads, keeps its aspect ratio while loading (no layout jank) and shows an error state.
import { useState, type ReactNode } from "react";
import { Icon } from "./icons";
import { Skeleton } from "./feedback";
import { cx } from "./util";

export interface ImageFrameProps {
  src: string | null | undefined;
  alt: string;
  /** Natural size, for the aspect ratio before load (default phone 390×844). */
  width?: number;
  height?: number;
  /** phone: rounded bezel · browser: window chrome with a URL bar · none: just the image. */
  frame?: "phone" | "browser" | "none";
  /** Text in the browser URL bar. */
  url?: string | null;
  /** Rendered over the image (pins, annotations), positioned in % of the image. */
  overlay?: ReactNode;
  /** Visual state ring: uncommitted (dashed amber), stale (stripes), try (violet), error, unexpected. */
  state?: "uncommitted" | "stale" | "try" | "error" | "unexpected" | null;
  eager?: boolean;
  className?: string;
  onClick?: () => void;
}

export function ImageFrame({ src, alt, width = 390, height = 844, frame = "none", url, overlay, state, eager, className, onClick }: ImageFrameProps) {
  const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
  const [lastSrc, setLastSrc] = useState(src);
  if (src !== lastSrc) {
    setLastSrc(src);
    setStatus("loading");
  }
  const img = (
    <div className="image-frame__viewport" style={{ aspectRatio: `${width} / ${height}` }}>
      {src && status !== "error" && (
        <img
          src={src}
          alt={alt}
          width={width}
          height={height}
          loading={eager ? "eager" : "lazy"}
          decoding="async"
          draggable={false}
          onLoad={() => setStatus("loaded")}
          onError={() => setStatus("error")}
          className={cx("image-frame__img", status === "loaded" && "is-loaded")}
        />
      )}
      {status === "loading" && src && <Skeleton className="image-frame__skeleton" width="100%" height="100%" radius={0} />}
      {(!src || status === "error") && (
        <div className="image-frame__missing">
          <Icon name={src ? "warning" : "image"} size={20} />
          <span>{src ? "Image failed to load" : "Not captured yet"}</span>
        </div>
      )}
      {overlay && <div className="image-frame__overlay">{overlay}</div>}
    </div>
  );
  const Tag = onClick ? "button" : "div";
  return (
    <Tag
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={cx("image-frame", `image-frame--${frame}`, state && `image-frame--${state}`, onClick && "image-frame--clickable", className)}
      aria-label={onClick ? alt : undefined}
    >
      {frame === "browser" && (
        <div className="image-frame__chrome" aria-hidden="true">
          <span className="image-frame__lights">
            <i />
            <i />
            <i />
          </span>
          {url && (
            <span className="image-frame__url">
              <Icon name="lock" size={10} />
              {url}
            </span>
          )}
        </div>
      )}
      {img}
    </Tag>
  );
}
