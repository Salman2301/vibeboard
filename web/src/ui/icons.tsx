// The vibeboard icon set: hand-drawn 24×24 stroked glyphs (currentColor, round caps).
//
//   <Icon name="comment" />                  16 px, inherits colour
//   <Icon name="sparkle" size={20} label="Agent" />   labelled (role="img") instead of aria-hidden
//
// Add an icon: append a path (or a small fragment) to ICONS below; the name becomes part of IconName.
import type { ReactNode, SVGProps } from "react";

const ICONS = {
  board: <><rect x="3" y="4" width="7" height="12" rx="1.5" /><rect x="14" y="8" width="7" height="12" rx="1.5" /><path d="M10 10h4" /></>,
  comment: <path d="M12 3.5a8.5 8.5 0 1 1-4.1 15.95L3.5 20.5l1.05-4.4A8.5 8.5 0 0 1 12 3.5Z" />,
  pin: <><path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11Z" /><circle cx="12" cy="10" r="2.25" /></>,
  send: <><path d="m21 3-9.5 9.5" /><path d="M21 3 14.5 21l-3-8.5L3 9.5 21 3Z" /></>,
  check: <path d="m4.5 12.5 5 5 10-11" />,
  "check-circle": <><circle cx="12" cy="12" r="9" /><path d="m8 12.5 3 3 5-6" /></>,
  x: <path d="M6 6l12 12M18 6 6 18" />,
  "chevron-down": <path d="m6 9 6 6 6-6" />,
  "chevron-up": <path d="m6 15 6-6 6 6" />,
  "chevron-left": <path d="m15 6-6 6 6 6" />,
  "chevron-right": <path d="m9 6 6 6-6 6" />,
  "chevrons-up-down": <path d="m8 9 4-4 4 4M8 15l4 4 4-4" />,
  "arrow-right": <path d="M4 12h16m-6-6 6 6-6 6" />,
  "arrow-left": <path d="M20 12H4m6-6-6 6 6 6" />,
  "arrow-up-right": <path d="M7 17 17 7M8 7h9v9" />,
  play: <path d="M7 4.5v15l12.5-7.5L7 4.5Z" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="2" />,
  refresh: <><path d="M20 11a8 8 0 0 0-14.6-4.5L4 8" /><path d="M4 3.5V8h4.5" /><path d="M4 13a8 8 0 0 0 14.6 4.5L20 16" /><path d="M20 20.5V16h-4.5" /></>,
  "git-branch": <><circle cx="6" cy="5.5" r="2.25" /><circle cx="6" cy="18.5" r="2.25" /><circle cx="18" cy="7.5" r="2.25" /><path d="M6 7.75v8.5M18 9.75c0 4.5-5 4.5-10.5 7" /></>,
  "git-commit": <><circle cx="12" cy="12" r="3.5" /><path d="M2.5 12h6M15.5 12h6" /></>,
  "git-merge": <><circle cx="6" cy="5.5" r="2.25" /><circle cx="6" cy="18.5" r="2.25" /><circle cx="18" cy="15" r="2.25" /><path d="M6 7.75v8.5M6 7.75c0 5 4.5 7.25 9.75 7.25" /></>,
  "pull-request": <><circle cx="6" cy="5.5" r="2.25" /><circle cx="6" cy="18.5" r="2.25" /><circle cx="18" cy="18.5" r="2.25" /><path d="M6 7.75v8.5M18 16.25V9a3 3 0 0 0-3-3h-4" /><path d="m13 3.5-2.5 2.5L13 8.5" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3.5 2" /></>,
  "time-travel": <><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6" /><path d="M3 3.5V8h4.5" /><path d="M12 7.5V12l3 2" /></>,
  layers: <><path d="m12 3.5 9 5-9 5-9-5 9-5Z" /><path d="m3 12.5 9 5 9-5" /><path d="m3 16.5 9 5 9-5" /></>,
  diff: <><rect x="4" y="3" width="16" height="18" rx="2.5" /><path d="M12 7v6M9 10h6M9 16.5h6" /></>,
  eye: <><path d="M2.5 12S6 5 12 5s9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7Z" /><circle cx="12" cy="12" r="3" /></>,
  "eye-off": <><path d="M3 3l18 18" /><path d="M10.6 5.1A10 10 0 0 1 12 5c6 0 9.5 7 9.5 7a17 17 0 0 1-2.9 3.7M6.6 6.6A16 16 0 0 0 2.5 12s3.5 7 9.5 7a9.6 9.6 0 0 0 5.4-1.6" /><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" /></>,
  phone: <><rect x="6.5" y="2.5" width="11" height="19" rx="2.5" /><path d="M10.5 5.5h3" /></>,
  tablet: <><rect x="4.5" y="2.5" width="15" height="19" rx="2" /><path d="M11 18.5h2" /></>,
  monitor: <><rect x="2.5" y="4" width="19" height="13" rx="2" /><path d="M8.5 21h7M12 17v4" /></>,
  globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.8 3 2.8 15 0 18M12 3c-2.8 3-2.8 15 0 18" /></>,
  table: <><rect x="4" y="3" width="8.5" height="14" rx="2" /><rect x="14.5" y="6" width="6" height="11" rx="1.5" /><path d="M2.5 20.5h19" /></>,
  cpu: <><rect x="6" y="6" width="12" height="12" rx="2" /><rect x="9.5" y="9.5" width="5" height="5" rx="1" /><path d="M9.5 2.5V6M14.5 2.5V6M9.5 18v3.5M14.5 18v3.5M2.5 9.5H6M2.5 14.5H6M18 9.5h3.5M18 14.5h3.5" /></>,
  bell: <><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15l1.5-2Z" /><path d="M10 21a2.2 2.2 0 0 0 4 0" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.55 1.55M17.15 17.15l1.55 1.55M5.3 18.7l1.55-1.55M17.15 6.85l1.55-1.55" /><circle cx="12" cy="12" r="7" /></>,
  search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m20 20-4.8-4.8" /></>,
  command: <path d="M9 6v12M15 6v12M9 9H6a3 3 0 1 1 3-3M15 9h3a3 3 0 1 0-3-3M9 15H6a3 3 0 1 0 3 3M15 15h3a3 3 0 1 1-3 3M9 9h6M9 15h6" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  trash: <><path d="M4 6.5h16M9.5 6.5V4.5h5v2M6 6.5l1 13a1.5 1.5 0 0 0 1.5 1.5h7a1.5 1.5 0 0 0 1.5-1.5l1-13" /><path d="M10 10.5v6M14 10.5v6" /></>,
  copy: <><rect x="8.5" y="8.5" width="12" height="12" rx="2" /><path d="M15.5 8.5V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v9A1.5 1.5 0 0 0 5 15.5h3.5" /></>,
  link: <><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1" /><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1" /></>,
  external: <><path d="M14 4h6v6M20 4l-9 9" /><path d="M18 14v4.5A1.5 1.5 0 0 1 16.5 20h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4.5 20.5c1-4 4-6 7.5-6s6.5 2 7.5 6" /></>,
  users: <><circle cx="9" cy="8.5" r="3.5" /><path d="M2.5 19.5c.8-3.4 3.3-5 6.5-5s5.7 1.6 6.5 5" /><path d="M15.5 5a3.5 3.5 0 0 1 0 7M18 14.5c1.8.6 3 2.2 3.5 5" /></>,
  lock: <><rect x="5" y="10.5" width="14" height="10" rx="2" /><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" /></>,
  unlock: <><rect x="5" y="10.5" width="14" height="10" rx="2" /><path d="M8 10.5V7.5a4 4 0 0 1 7.6-1.7" /></>,
  sparkle: <path d="M12 3c.6 4.6 3.4 7.4 8 8-4.6.6-7.4 3.4-8 8-.6-4.6-3.4-7.4-8-8 4.6-.6 7.4-3.4 8-8Z" />,
  robot: <><rect x="4.5" y="8" width="15" height="11" rx="3" /><path d="M12 8V4.5M12 4.5h.01" /><circle cx="9" cy="13.5" r="1.1" /><circle cx="15" cy="13.5" r="1.1" /><path d="M2.5 12.5v3M21.5 12.5v3" /></>,
  warning: <><path d="M10.3 4.2 2.8 17.5A2 2 0 0 0 4.5 20.5h15a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0Z" /><path d="M12 9.5v4M12 17h.01" /></>,
  error: <><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6M15 9l-6 6" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5.5M12 7.5h.01" /></>,
  image: <><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="9.5" r="1.75" /><path d="m21 15.5-4.5-4.5L7 20" /></>,
  paperclip: <path d="m20 11.5-7.8 7.8a5 5 0 0 1-7-7l8.4-8.4a3.4 3.4 0 0 1 4.8 4.8l-8.4 8.4a1.7 1.7 0 0 1-2.4-2.4l7.7-7.7" />,
  pen: <><path d="M15.5 4.5 19.5 8.5 8.5 19.5H4.5v-4l11-11Z" /><path d="m13.5 6.5 4 4" /></>,
  square: <rect x="4.5" y="4.5" width="15" height="15" rx="2" />,
  "arrow-tool": <><path d="M5 19 19 5" /><path d="M10 5h9v9" /></>,
  undo: <><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></>,
  filter: <path d="M3.5 5h17l-6.5 8v5.5l-4 2V13l-6.5-8Z" />,
  sidebar: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></>,
  maximize: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  minimize: <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" /></>,
  moon: <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z" />,
  "sun-moon": <><path d="M12 3a9 9 0 0 0 0 18Z" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="9" /></>,
  zap: <path d="M13 2.5 4.5 13.5H11l-1 8 8.5-11H12l1-8Z" />,
  terminal: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 3 3-3 3M12.5 15H17" /></>,
  logs: <path d="M4 6h16M4 10h16M4 14h10M4 18h7" />,
  flag: <><path d="M5 21V4" /><path d="M5 4h11l-2 4 2 4H5" /></>,
  share: <><circle cx="18" cy="5.5" r="2.5" /><circle cx="6" cy="12" r="2.5" /><circle cx="18" cy="18.5" r="2.5" /><path d="m8.2 10.8 7.6-4.1M8.2 13.2l7.6 4.1" /></>,
  inbox: <><path d="M3.5 13 6 4.5h12l2.5 8.5v6a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19v-6Z" /><path d="M3.5 13H8.5l1 2.5h5l1-2.5h5" /></>,
  home: <><path d="M4 10.5 12 4l8 6.5V19a1.5 1.5 0 0 1-1.5 1.5H15V15h-6v5.5H5.5A1.5 1.5 0 0 1 4 19v-8.5Z" /></>,
  more: <><circle cx="5.5" cy="12" r="1.25" fill="currentColor" /><circle cx="12" cy="12" r="1.25" fill="currentColor" /><circle cx="18.5" cy="12" r="1.25" fill="currentColor" /></>,
  "more-vertical": <><circle cx="12" cy="5.5" r="1.25" fill="currentColor" /><circle cx="12" cy="12" r="1.25" fill="currentColor" /><circle cx="12" cy="18.5" r="1.25" fill="currentColor" /></>,
  folder: <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5v-12Z" />,
  file: <><path d="M6 3h8l5 5v12.5a.5.5 0 0 1-.5.5H6a.5.5 0 0 1-.5-.5v-17A.5.5 0 0 1 6 3Z" /><path d="M14 3v5h5" /></>,
  code: <path d="m8.5 7-5 5 5 5M15.5 7l5 5-5 5" />,
  keyboard: <><rect x="2.5" y="6" width="19" height="12" rx="2" /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7.5 14h9" /></>,
  plug: <><path d="M9 2.5V7M15 2.5V7" /><path d="M6 7h12v3.5a6 6 0 0 1-12 0V7Z" /><path d="M12 16.5v5" /></>,
  wand: <><path d="m4 20 11-11" /><path d="m13 7 2-2 4 4-2 2" /><path d="M18 2.5v3M16.5 4h3M7 3v2M6 4h2" /></>,
  compass: <><circle cx="12" cy="12" r="9" /><path d="m15.5 8.5-2 5-5 2 2-5 5-2Z" /></>,
  history: <><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6" /><path d="M3 3.5V8h4.5" /></>,
  "split-view": <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16" /></>,
  dot: <circle cx="12" cy="12" r="4" fill="currentColor" stroke="none" />,
  // design canvas tools and layers
  cursor: <path d="M5.5 3.5 18.5 11l-5.6 1.6-2.9 5.4-4.5-14.5Z" />,
  hand: <><path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V11" /><path d="M11 10.5V4a1.5 1.5 0 0 1 3 0v6.5" /><path d="M14 10.5V5.5a1.5 1.5 0 0 1 3 0V14" /><path d="M8 12.5 6.6 11a1.6 1.6 0 0 0-2.4 2.1L7.5 18a6 6 0 0 0 5 2.5h.5a5 5 0 0 0 5-5V9.5a1.5 1.5 0 0 1 3 0" /></>,
  frame: <path d="M8 3v18M16 3v18M3 8h18M3 16h18" />,
  circle: <circle cx="12" cy="12" r="8" />,
  line: <path d="M5 19 19 5" />,
  type: <path d="M5 6.5V5h14v1.5M12 5v14M9.5 19h5" />,
  group: <><rect x="3.5" y="3.5" width="17" height="17" rx="2" strokeDasharray="3 3" /><rect x="7.5" y="7.5" width="9" height="9" rx="1" /></>,
  "auto-layout": <><rect x="4" y="4" width="16" height="6" rx="1.5" /><rect x="4" y="14" width="16" height="6" rx="1.5" /></>,
  "box-select": <rect x="4.5" y="4.5" width="15" height="15" rx="1" strokeDasharray="3 2.5" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;
export const ICON_NAMES = Object.keys(ICONS) as IconName[];

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "name" | "stroke"> {
  name: IconName;
  /** px; default 16. */
  size?: number;
  /** Stroke width in 24-unit space; default 1.85. */
  stroke?: number;
  /** When set, the icon is announced (role="img"); otherwise it is decorative. */
  label?: string;
}

export function Icon({ name, size = 16, stroke = 1.85, label, className, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className ? `icon ${className}` : "icon"}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      {...rest}
    >
      {ICONS[name]}
    </svg>
  );
}

/** The vibeboard mark (board tile, screen over its previous version, lime pin), as an inline SVG. */
export function LogoMark({ size = 28, title = "vibeboard" }: { size?: number; title?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" role="img" aria-label={title} className="logo-mark">
      <rect width="64" height="64" rx="14" fill="#16161a" />
      <rect x="12" y="20" width="24" height="36" rx="5" fill="#5c5c60" />
      <rect x="18.5" y="14.5" width="27" height="39" rx="6.5" fill="#16161a" />
      <rect x="20" y="16" width="24" height="36" rx="5" fill="#ffffff" />
      <rect x="28.25" y="19.2" width="7.5" height="2.6" rx="1.3" fill="#16161a" />
      <rect x="0.5" y="0.5" width="63" height="63" rx="13.5" fill="none" stroke="#ffffff" strokeOpacity="0.14" className="logo-mark__edge" />
      <path d="M46 6.25A8.75 8.75 0 0 1 54.75 15A8.75 8.75 0 0 1 46 23.75L40.54 23.75A3.29 3.29 0 0 1 37.25 20.46L37.25 15A8.75 8.75 0 0 1 46 6.25Z" fill="#16161a" />
      <path d="M46 8A7 7 0 0 1 53 15A7 7 0 0 1 46 22L40.54 22A1.54 1.54 0 0 1 39 20.46L39 15A7 7 0 0 1 46 8Z" fill="#c6f432" />
    </svg>
  );
}
