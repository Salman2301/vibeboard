// The UI kit's Common group: platform-neutral pieces (buttons, fields, toggles, avatars, cards, rows, toasts) in the
// web palette (slate neutrals, indigo brand, Inter, a 4/8 grid, 10px controls and 16px cards).
import type { KitItem } from "./index";
import { W, avatar, ic } from "./parts";

const F = `font-family:${W.font}`;

export const COMMON_KIT: KitItem[] = [
  {
    id: "c-button-primary",
    name: "Button",
    group: "common",
    keywords: "primary cta",
    width: 160,
    height: 44,
    html: `<button data-name="Button" data-role="button" style="${F};display:flex;align-items:center;justify-content:center;gap:8px;width:160px;height:44px;padding:0 20px;border-radius:10px;background:${W.primary};color:#ffffff;font-size:15px;font-weight:600;letter-spacing:-0.1px;box-shadow:0 1px 2px rgba(79,70,229,0.3), inset 0 1px 0 rgba(255,255,255,0.12)">Continue</button>`,
  },
  {
    id: "c-button-secondary",
    name: "Secondary button",
    group: "common",
    keywords: "outline",
    width: 160,
    height: 44,
    html: `<button data-name="Secondary button" data-role="button" style="${F};display:flex;align-items:center;justify-content:center;gap:8px;width:160px;height:44px;padding:0 20px;border-radius:10px;background:#ffffff;color:${W.ink};border:1px solid ${W.border};font-size:15px;font-weight:600;letter-spacing:-0.1px;box-shadow:0 1px 2px rgba(15,23,42,0.05)">${ic("plus", 18, W.ink, 2)}<span>New project</span></button>`,
  },
  {
    id: "c-button-ghost",
    name: "Ghost button",
    group: "common",
    keywords: "text link tertiary",
    width: 120,
    height: 44,
    html: `<button data-name="Ghost button" data-role="button" style="${F};display:flex;align-items:center;justify-content:center;gap:6px;width:120px;height:44px;padding:0 16px;border-radius:10px;color:${W.primary};font-size:15px;font-weight:600">Learn more</button>`,
  },
  {
    id: "c-input",
    name: "Text field",
    group: "common",
    keywords: "input form email label",
    width: 320,
    height: 74,
    html: `<label data-name="Text field" style="${F};display:flex;flex-direction:column;gap:6px;width:320px">
  <span style="font-size:13px;font-weight:500;color:${W.text}">Email</span>
  <input type="email" placeholder="you@company.com" style="height:44px;padding:0 14px;border-radius:10px;border:1px solid ${W.border};background:#ffffff;font-size:15px;color:${W.ink};box-shadow:0 1px 2px rgba(15,23,42,0.04)">
</label>`,
  },
  {
    id: "c-search",
    name: "Search field",
    group: "common",
    keywords: "search input",
    width: 320,
    height: 40,
    html: `<div data-name="Search field" data-role="search" style="${F};display:flex;align-items:center;gap:8px;width:320px;height:40px;padding:0 14px;border-radius:999px;background:#f1f5f9;color:${W.faint}">${ic("search", 18, W.faint, 2)}<span style="flex:1;font-size:15px;color:${W.faint}">Search</span><span style="font-size:12px;font-weight:500;color:${W.faint};padding:2px 6px;border-radius:6px;background:#ffffff;border:1px solid ${W.border}">⌘K</span></div>`,
  },
  {
    id: "c-checkbox",
    name: "Checkbox",
    group: "common",
    keywords: "check terms",
    width: 280,
    height: 22,
    html: `<label data-name="Checkbox" style="${F};display:flex;align-items:center;gap:10px;width:280px">
  <div data-name="Box" style="width:20px;height:20px;border-radius:6px;background:${W.primary};display:flex;align-items:center;justify-content:center;flex-shrink:0">${ic("check", 14, "#ffffff", 3)}</div>
  <span style="font-size:15px;color:${W.text}">Remember me for 30 days</span>
</label>`,
  },
  {
    id: "c-toggle",
    name: "Toggle",
    group: "common",
    keywords: "switch",
    width: 280,
    height: 28,
    html: `<div data-name="Toggle row" style="${F};display:flex;align-items:center;justify-content:space-between;width:280px">
  <span style="font-size:15px;color:${W.ink}">Email notifications</span>
  <div data-name="Toggle" data-role="switch" style="width:44px;height:26px;border-radius:999px;background:${W.primary};padding:3px;display:flex;justify-content:flex-end;flex-shrink:0"><div style="width:20px;height:20px;border-radius:50%;background:#ffffff;box-shadow:0 1px 3px rgba(15,23,42,0.25)"></div></div>
</div>`,
  },
  {
    id: "c-avatar",
    name: "Avatar",
    group: "common",
    keywords: "user profile picture",
    width: 40,
    height: 40,
    html: avatar("MS", 40),
  },
  {
    id: "c-avatar-group",
    name: "Avatar group",
    group: "common",
    keywords: "people team stack",
    width: 124,
    height: 36,
    html: `<div data-name="Avatar group" style="${F};display:flex;align-items:center;width:124px">
  <div style="border:2px solid #ffffff;border-radius:50%">${avatar("AL", 32, "#fde68a", "#fbbf24", "#78350f")}</div>
  <div style="border:2px solid #ffffff;border-radius:50%;margin-left:-10px">${avatar("JK", 32, "#bbf7d0", "#4ade80", "#14532d")}</div>
  <div style="border:2px solid #ffffff;border-radius:50%;margin-left:-10px">${avatar("RM", 32, "#fbcfe8", "#f472b6", "#831843")}</div>
  <div style="width:36px;height:36px;border:2px solid #ffffff;border-radius:50%;margin-left:-10px;background:#f1f5f9;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:600;color:${W.muted}"><span>+5</span></div>
</div>`,
  },
  {
    id: "c-badge",
    name: "Badge",
    group: "common",
    keywords: "tag pill status label",
    width: 76,
    height: 22,
    html: `<div data-name="Badge" style="${F};display:flex;align-items:center;gap:6px;width:76px;height:22px;padding:0 8px;border-radius:999px;background:${W.successSoft};color:#15803d;font-size:12px;font-weight:600"><div style="width:6px;height:6px;border-radius:50%;background:${W.success}"></div><span>Active</span></div>`,
  },
  {
    id: "c-card",
    name: "Card",
    group: "common",
    keywords: "panel container",
    width: 320,
    height: 196,
    html: `<article data-name="Card" style="${F};display:flex;flex-direction:column;gap:16px;width:320px;padding:20px;border-radius:16px;background:#ffffff;border:1px solid ${W.border};box-shadow:${W.shadow}">
  <div style="display:flex;align-items:center;gap:12px">
    <div style="width:40px;height:40px;border-radius:10px;background:${W.primarySoft};display:flex;align-items:center;justify-content:center">${ic("zap", 20, W.primary, 2)}</div>
    <div style="display:flex;flex-direction:column;gap:2px">
      <h3 style="font-size:16px;font-weight:600;color:${W.ink};letter-spacing:-0.2px">Instant deploys</h3>
      <p style="font-size:13px;color:${W.muted}">Updated 2 hours ago</p>
    </div>
  </div>
  <p style="font-size:14px;line-height:1.55;color:${W.text}">Push to main and your changes are live in seconds, with a preview link for every branch.</p>
  <div style="display:flex;align-items:center;gap:6px;color:${W.primary};font-size:14px;font-weight:600"><span>View details</span>${ic("arrow-right", 16, W.primary, 2)}</div>
</article>`,
  },
  {
    id: "c-list-row",
    name: "List row",
    group: "common",
    keywords: "cell item contact",
    width: 360,
    height: 64,
    html: `<div data-name="List row" style="${F};display:flex;align-items:center;gap:12px;width:360px;height:64px;padding:0 16px;background:#ffffff">
  ${avatar("SC", 40, "#ddd6fe", "#a78bfa", "#4c1d95")}
  <div style="flex:1;display:flex;flex-direction:column;gap:2px;min-width:0">
    <p style="font-size:15px;font-weight:600;color:${W.ink}">Sarah Chen</p>
    <p style="font-size:13px;color:${W.muted}">Product designer · San Francisco</p>
  </div>
  ${ic("chevron-right", 18, W.faint, 2)}
</div>`,
  },
  {
    id: "c-divider",
    name: "Divider",
    group: "common",
    keywords: "separator line hr rule",
    width: 320,
    height: 1,
    html: `<div data-name="Divider" style="width:320px;height:1px;background:${W.border}"></div>`,
  },
  {
    id: "c-divider-label",
    name: "Divider with label",
    group: "common",
    keywords: "or separator",
    width: 320,
    height: 18,
    html: `<div data-name="Divider with label" style="${F};display:flex;align-items:center;gap:12px;width:320px"><div style="flex:1;height:1px;background:${W.border}"></div><span style="font-size:13px;color:${W.faint}">or</span><div style="flex:1;height:1px;background:${W.border}"></div></div>`,
  },
  {
    id: "c-empty",
    name: "Empty state",
    group: "common",
    keywords: "blank nothing zero",
    width: 320,
    height: 260,
    html: `<div data-name="Empty state" style="${F};display:flex;flex-direction:column;align-items:center;gap:16px;width:320px;padding:32px 24px;text-align:center">
  <div style="width:64px;height:64px;border-radius:20px;background:${W.primarySoft};display:flex;align-items:center;justify-content:center">${ic("inbox", 30, W.primary, 1.8)}</div>
  <div style="display:flex;flex-direction:column;gap:6px">
    <h3 style="font-size:17px;font-weight:600;color:${W.ink};letter-spacing:-0.2px">No messages yet</h3>
    <p style="font-size:14px;line-height:1.5;color:${W.muted}">When someone writes to you, the conversation shows up here.</p>
  </div>
  <button style="display:flex;align-items:center;gap:6px;height:40px;padding:0 16px;border-radius:10px;background:${W.primary};color:#ffffff;font-size:14px;font-weight:600">${ic("plus", 16, "#ffffff", 2.2)}<span>New message</span></button>
</div>`,
  },
  {
    id: "c-toast",
    name: "Toast",
    group: "common",
    keywords: "snackbar notification alert",
    width: 340,
    height: 52,
    html: `<div data-name="Toast" data-role="toast" style="${F};display:flex;align-items:center;gap:12px;width:340px;height:52px;padding:0 8px 0 16px;border-radius:12px;background:#111827;color:#ffffff;box-shadow:0 12px 24px -6px rgba(15,23,42,0.35)">
  <div style="width:20px;height:20px;border-radius:50%;background:#22c55e;display:flex;align-items:center;justify-content:center;flex-shrink:0">${ic("check", 12, "#ffffff", 3)}</div>
  <span style="flex:1;font-size:14px;font-weight:500">Changes saved</span>
  <button style="display:flex;align-items:center;justify-content:center;height:36px;padding:0 12px;border-radius:8px;color:#a5b4fc;font-size:14px;font-weight:600">Undo</button>
</div>`,
  },
  {
    id: "c-alert",
    name: "Alert",
    group: "common",
    keywords: "callout banner warning info",
    width: 360,
    height: 76,
    html: `<div data-name="Alert" data-role="alert" style="${F};display:flex;gap:12px;width:360px;padding:14px 16px;border-radius:12px;background:${W.warnSoft};border:1px solid #fde68a">
  ${ic("alert-circle", 20, W.warn, 2)}
  <div style="display:flex;flex-direction:column;gap:2px">
    <p style="font-size:14px;font-weight:600;color:#78350f">Your trial ends in 3 days</p>
    <p style="font-size:13px;line-height:1.45;color:#92400e">Add a payment method to keep your projects running.</p>
  </div>
</div>`,
  },
  {
    id: "c-progress",
    name: "Progress",
    group: "common",
    keywords: "bar loading upload",
    width: 320,
    height: 40,
    html: `<div data-name="Progress" style="${F};display:flex;flex-direction:column;gap:8px;width:320px">
  <div style="display:flex;justify-content:space-between;font-size:13px"><span style="font-weight:500;color:${W.ink}">Uploading 12 files</span><span style="color:${W.muted}">68%</span></div>
  <div style="height:8px;border-radius:999px;background:#e2e8f0"><div style="width:68%;height:8px;border-radius:999px;background:${W.primary}"></div></div>
</div>`,
  },
  {
    id: "c-tabs",
    name: "Tabs",
    group: "common",
    keywords: "segmented navigation",
    width: 360,
    height: 41,
    html: `<div data-name="Tabs" data-role="tabs" style="${F};display:flex;gap:24px;width:360px;border-bottom:1px solid ${W.border}">
  <div style="padding:10px 0;border-bottom:2px solid ${W.primary};margin-bottom:-1px;font-size:14px;font-weight:600;color:${W.ink}"><span>Overview</span></div>
  <div style="padding:10px 0;font-size:14px;font-weight:500;color:${W.muted}"><span>Activity</span></div>
  <div style="padding:10px 0;font-size:14px;font-weight:500;color:${W.muted}"><span>Settings</span></div>
</div>`,
  },
];
