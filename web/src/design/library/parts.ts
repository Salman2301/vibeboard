// Small HTML builders the design library (UI kit and screen templates) is written with: icons of the design icon set,
// the platform palettes and type stacks, and the pieces many screens share (status bars, home indicator, tab bars).
// Everything returns HTML strings in the dialect parseDesignHtml reads (src/shared/design-html.ts): inline styles,
// <i data-icon> for icons, data-name for layer names.

/** An icon of the design icon set (src/shared/design-icons.ts). */
export function ic(name: string, size = 20, color = "currentColor", stroke?: number): string {
  return `<i data-icon="${name}" style="width:${size}px;height:${size}px;color:${color};flex-shrink:0${stroke ? `;stroke-width:${stroke}` : ""}"></i>`;
}

/** Common and web: slate neutrals, an indigo brand, Inter. */
export const W = {
  font: "Inter, system-ui, sans-serif",
  ink: "#0f172a",
  text: "#334155",
  muted: "#64748b",
  faint: "#94a3b8",
  border: "#e2e8f0",
  line: "#f1f5f9",
  subtle: "#f8fafc",
  primary: "#4f46e5",
  primarySoft: "#eef2ff",
  success: "#16a34a",
  successSoft: "#dcfce7",
  warn: "#b45309",
  warnSoft: "#fef3c7",
  danger: "#dc2626",
  dangerSoft: "#fee2e2",
  shadow: "0 1px 2px rgba(15,23,42,0.04), 0 1px 3px rgba(15,23,42,0.06)",
  shadowLg: "0 12px 32px -8px rgba(15,23,42,0.18), 0 4px 8px -4px rgba(15,23,42,0.08)",
};

/** iOS: the system colours and the SF type stack. */
export const I = {
  font: "-apple-system, system-ui, Inter, sans-serif",
  label: "#000000",
  secondary: "#8a8a8e",
  tertiary: "#c4c4c7",
  separator: "rgba(60,60,67,0.18)",
  grouped: "#f2f2f7",
  fill: "rgba(118,118,128,0.12)",
  blue: "#007aff",
  green: "#34c759",
  red: "#ff3b30",
  orange: "#ff9500",
  yellow: "#ffcc00",
  indigo: "#5856d6",
  pink: "#ff2d55",
  teal: "#30b0c7",
  purple: "#af52de",
  gray: "#8e8e93",
};

/** Material 3 baseline (light) and Roboto. */
export const M = {
  font: "Roboto, system-ui, sans-serif",
  primary: "#6750a4",
  onPrimary: "#ffffff",
  primaryContainer: "#eaddff",
  onPrimaryContainer: "#21005d",
  secondaryContainer: "#e8def8",
  onSecondaryContainer: "#1d192b",
  tertiaryContainer: "#ffd8e4",
  surface: "#fef7ff",
  container: "#f3edf7",
  containerLow: "#f7f2fa",
  containerHigh: "#ece6f0",
  onSurface: "#1d1b20",
  onVariant: "#49454f",
  outline: "#79747e",
  outlineVariant: "#cac4d0",
};

/** The iPhone status bar (time, signal, wifi, battery), 54px tall, full width. */
export function iosStatusBar(color = "#000000"): string {
  const bar = (h: number) => `<div style="width:3px;height:${h}px;background:${color};border-radius:1px"></div>`;
  return `<div data-name="Status bar" style="display:flex;align-items:center;justify-content:space-between;height:54px;padding:4px 28px 0 50px;flex-shrink:0;color:${color}">
  <span style="font-family:${I.font};font-size:17px;font-weight:600;letter-spacing:-0.3px">9:41</span>
  <div data-name="Indicators" style="display:flex;align-items:center;gap:6px">
    <div data-name="Signal" style="display:flex;align-items:flex-end;gap:1.5px;height:12px">${bar(4)}${bar(6)}${bar(8.5)}${bar(11)}</div>
    ${ic("wifi", 17, color, 2.4)}
    <div data-name="Battery" style="display:flex;align-items:center;gap:1px">
      <div style="width:25px;height:12px;border:1px solid ${color === "#000000" ? "rgba(0,0,0,0.35)" : "rgba(255,255,255,0.45)"};border-radius:4px;padding:1.5px"><div style="width:100%;height:100%;background:${color};border-radius:2px"></div></div>
      <div style="width:1.5px;height:4px;background:${color};opacity:0.4;border-radius:0 1px 1px 0"></div>
    </div>
  </div>
</div>`;
}

/** The Android status bar (time left, icons right), 40px. */
export function androidStatusBar(color = M.onSurface): string {
  return `<div data-name="Status bar" style="display:flex;align-items:center;justify-content:space-between;height:40px;padding:0 24px;flex-shrink:0;color:${color}">
  <span style="font-family:${M.font};font-size:14px;font-weight:500;letter-spacing:0.1px">9:30</span>
  <div data-name="Indicators" style="display:flex;align-items:center;gap:6px">${ic("wifi", 16, color, 2.4)}${ic("battery", 18, color, 2.2)}</div>
</div>`;
}

/** The iPhone home indicator strip, 34px. */
export function homeIndicator(color = "#000000"): string {
  return `<div data-name="Home indicator" style="display:flex;align-items:flex-end;justify-content:center;height:34px;padding-bottom:8px;flex-shrink:0"><div style="width:139px;height:5px;border-radius:3px;background:${color}"></div></div>`;
}

/** The Android gesture bar, 24px. */
export function gestureBar(): string {
  return `<div data-name="Gesture bar" style="display:flex;align-items:center;justify-content:center;height:24px;flex-shrink:0"><div style="width:108px;height:4px;border-radius:2px;background:${M.onSurface};opacity:0.4"></div></div>`;
}

/** An iOS tab bar with these tabs (icon, label); `active` is the selected index. Includes the home indicator. */
export function iosTabBar(tabs: [string, string][], active = 0, accent = I.blue): string {
  const items = tabs
    .map(
      ([icon, label], i) =>
        `<div data-name="${label}" style="flex:1;display:flex;flex-direction:column;align-items:center;gap:3px;padding-top:7px;color:${i === active ? accent : "#999999"}">${ic(icon, 25, "currentColor", i === active ? 2.2 : 1.8)}<span style="font-family:${I.font};font-size:10px;font-weight:500;letter-spacing:0.1px">${label}</span></div>`,
    )
    .join("");
  return `<nav data-name="Tab bar" data-role="tab bar" style="display:flex;flex-direction:column;flex-shrink:0;background:rgba(249,249,249,0.94);border-top:0.5px solid rgba(0,0,0,0.18);backdrop-filter:blur(20px)">
  <div style="display:flex;height:49px">${items}</div>
  ${homeIndicator()}
</nav>`;
}

/** An avatar: initials on a soft gradient. */
export function avatar(initials: string, size = 40, from = "#c7d2fe", to = "#a5b4fc", color = "#3730a3"): string {
  return `<div data-name="Avatar" style="width:${size}px;height:${size}px;border-radius:50%;flex-shrink:0;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg, ${from}, ${to});color:${color};font-size:${Math.round(size * 0.38)}px;font-weight:600;letter-spacing:-0.2px"><span>${initials}</span></div>`;
}

/** A picture placeholder: a soft gradient tile with an icon (no external images). */
export function picture(w: string, h: string, from: string, to: string, icon = "image", radius = 12, iconColor = "rgba(255,255,255,0.85)"): string {
  return `<div data-name="Picture" style="width:${w};height:${h};border-radius:${radius}px;flex-shrink:0;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg, ${from}, ${to})">${ic(icon, 28, iconColor, 1.6)}</div>`;
}
