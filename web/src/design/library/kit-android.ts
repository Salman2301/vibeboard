// The UI kit's Android group: Material 3 pieces at Pixel 9 width (412px) in the baseline light scheme: status bar,
// top app bars, navigation bar, FABs, chips, cards, a list item, a text field and a dialog. Roboto, M3 type roles
// (title large 22, body large 16, label large 14) and M3 shapes (full pills, 12px cards, 16px FABs, 28px dialogs).
import type { KitItem } from "./index";
import { M, androidStatusBar, gestureBar, ic } from "./parts";

const F = `font-family:${M.font}`;

function navItem(icon: string, label: string, active: boolean): string {
  return `<div data-name="${label}" style="flex:1;display:flex;flex-direction:column;align-items:center;gap:4px;padding-top:12px">
  <div style="width:64px;height:32px;border-radius:16px;display:flex;align-items:center;justify-content:center;${active ? `background:${M.secondaryContainer}` : ""}">${ic(icon, 24, active ? M.onSecondaryContainer : M.onVariant, active ? 2.2 : 1.8)}</div>
  <span style="font-size:12px;font-weight:${active ? 700 : 500};letter-spacing:0.5px;color:${active ? M.onSurface : M.onVariant}">${label}</span>
</div>`;
}

export function m3NavBar(active = 0): string {
  const items: [string, string][] = [["home", "Home"], ["search", "Explore"], ["bookmark", "Saved"], ["user", "Profile"]];
  return `<nav data-name="Navigation bar" data-role="navigation bar" style="${F};display:flex;flex-direction:column;flex-shrink:0;background:${M.container}">
  <div style="display:flex;height:80px">${items.map(([i, l], n) => navItem(i, l, n === active)).join("")}</div>
  ${gestureBar()}
</nav>`;
}

export const ANDROID_KIT: KitItem[] = [
  {
    id: "a-status-bar",
    name: "Status bar",
    group: "android",
    width: 412,
    height: 40,
    fill: true,
    dock: "top",
    html: androidStatusBar().replace('style="display:flex', 'style="width:412px;display:flex'),
  },
  {
    id: "a-top-bar",
    name: "Top app bar",
    group: "android",
    keywords: "header toolbar small",
    width: 412,
    height: 64,
    fill: true,
    dock: "top",
    html: `<header data-name="Top app bar" data-role="app bar" style="${F};display:flex;align-items:center;gap:4px;width:412px;height:64px;padding:0 4px;background:${M.surface}">
  <div style="width:48px;height:48px;display:flex;align-items:center;justify-content:center">${ic("arrow-left", 24, M.onSurface, 2)}</div>
  <h1 style="flex:1;font-size:22px;font-weight:400;color:${M.onSurface}">Inbox</h1>
  <div style="width:48px;height:48px;display:flex;align-items:center;justify-content:center">${ic("search", 24, M.onVariant, 2)}</div>
  <div style="width:48px;height:48px;display:flex;align-items:center;justify-content:center">${ic("more-vertical", 24, M.onVariant, 2)}</div>
</header>`,
  },
  {
    id: "a-top-bar-medium",
    name: "Medium top app bar",
    group: "android",
    keywords: "header large title",
    width: 412,
    height: 112,
    fill: true,
    dock: "top",
    html: `<header data-name="Medium top app bar" data-role="app bar" style="${F};display:flex;flex-direction:column;width:412px;height:112px;padding:0 4px;background:${M.surface}">
  <div style="display:flex;align-items:center;justify-content:space-between;height:64px">
    <div style="width:48px;height:48px;display:flex;align-items:center;justify-content:center">${ic("menu", 24, M.onSurface, 2)}</div>
    <div style="display:flex"><div style="width:48px;height:48px;display:flex;align-items:center;justify-content:center">${ic("bell", 24, M.onVariant, 2)}</div><div style="width:48px;height:48px;display:flex;align-items:center;justify-content:center">${ic("settings", 24, M.onVariant, 2)}</div></div>
  </div>
  <h1 style="padding:0 12px;font-size:28px;font-weight:400;line-height:36px;color:${M.onSurface}">Good morning</h1>
</header>`,
  },
  {
    id: "a-nav-bar",
    name: "Navigation bar",
    group: "android",
    keywords: "bottom tabs",
    width: 412,
    height: 104,
    fill: true,
    dock: "bottom",
    html: m3NavBar(0).replace('style="font-family', 'style="width:412px;height:104px;font-family'),
  },
  {
    id: "a-fab",
    name: "FAB",
    group: "android",
    keywords: "floating action button compose",
    width: 56,
    height: 56,
    html: `<button data-name="FAB" data-role="button" style="width:56px;height:56px;border-radius:16px;background:${M.primaryContainer};display:flex;align-items:center;justify-content:center;box-shadow:0 3px 6px rgba(0,0,0,0.15), 0 1px 2px rgba(0,0,0,0.12)">${ic("edit", 24, M.onPrimaryContainer, 2)}</button>`,
  },
  {
    id: "a-fab-extended",
    name: "Extended FAB",
    group: "android",
    keywords: "floating action button label",
    width: 148,
    height: 56,
    html: `<button data-name="Extended FAB" data-role="button" style="${F};display:flex;align-items:center;gap:12px;width:148px;height:56px;padding:0 20px 0 16px;border-radius:16px;background:${M.primaryContainer};color:${M.onPrimaryContainer};box-shadow:0 3px 6px rgba(0,0,0,0.15), 0 1px 2px rgba(0,0,0,0.12)">${ic("plus", 24, M.onPrimaryContainer, 2)}<span style="font-size:14px;font-weight:500;letter-spacing:0.1px">New task</span></button>`,
  },
  {
    id: "a-chips",
    name: "Filter chips",
    group: "android",
    keywords: "chip tags filter",
    width: 380,
    height: 32,
    html: `<div data-name="Filter chips" data-role="filters" style="${F};display:flex;gap:8px;width:380px">
  <div style="display:flex;align-items:center;gap:8px;height:32px;padding:0 16px 0 8px;border-radius:8px;background:${M.secondaryContainer};color:${M.onSecondaryContainer}">${ic("check", 18, M.onSecondaryContainer, 2.2)}<span style="font-size:14px;font-weight:500;letter-spacing:0.1px">Open now</span></div>
  <div style="display:flex;align-items:center;height:32px;padding:0 16px;border-radius:8px;border:1px solid ${M.outlineVariant};color:${M.onVariant}"><span style="font-size:14px;font-weight:500;letter-spacing:0.1px">Top rated</span></div>
  <div style="display:flex;align-items:center;gap:8px;height:32px;padding:0 8px 0 16px;border-radius:8px;border:1px solid ${M.outlineVariant};color:${M.onVariant}"><span style="font-size:14px;font-weight:500;letter-spacing:0.1px">Price</span>${ic("chevron-down", 18, M.onVariant, 2)}</div>
</div>`,
  },
  {
    id: "a-assist-chip",
    name: "Assist chip",
    group: "android",
    keywords: "chip suggestion",
    width: 140,
    height: 32,
    html: `<div data-name="Assist chip" style="${F};display:flex;align-items:center;gap:8px;width:140px;height:32px;padding:0 16px 0 8px;border-radius:8px;border:1px solid ${M.outlineVariant};color:${M.onSurface}">${ic("calendar", 18, M.primary, 2)}<span style="font-size:14px;font-weight:500;letter-spacing:0.1px">Add to plan</span></div>`,
  },
  {
    id: "a-card",
    name: "Card",
    group: "android",
    keywords: "elevated outlined media",
    width: 380,
    height: 278,
    html: `<article data-name="Card" style="${F};display:flex;flex-direction:column;width:380px;border-radius:12px;background:${M.containerLow};overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.12), 0 1px 2px rgba(0,0,0,0.08)">
  <div data-name="Media" style="height:140px;background:linear-gradient(135deg, #d0bcff, #f6b7d0);display:flex;align-items:center;justify-content:center">${ic("map", 40, "rgba(255,255,255,0.9)", 1.6)}</div>
  <div style="display:flex;flex-direction:column;gap:4px;padding:16px 16px 0">
    <h3 style="font-size:16px;font-weight:500;letter-spacing:0.15px;color:${M.onSurface}">Weekend in Lisbon</h3>
    <p style="font-size:14px;line-height:20px;letter-spacing:0.25px;color:${M.onVariant}">3 days · 4 friends · From $420</p>
  </div>
  <div style="display:flex;justify-content:flex-end;gap:8px;padding:16px">
    <button style="display:flex;align-items:center;justify-content:center;height:40px;padding:0 16px;border-radius:999px;border:1px solid ${M.outline};color:${M.primary};font-size:14px;font-weight:500">Details</button>
    <button style="display:flex;align-items:center;justify-content:center;height:40px;padding:0 24px;border-radius:999px;background:${M.primary};color:${M.onPrimary};font-size:14px;font-weight:500">Book</button>
  </div>
</article>`,
  },
  {
    id: "a-list-item",
    name: "List item",
    group: "android",
    keywords: "row two-line",
    width: 412,
    height: 72,
    fill: true,
    html: `<div data-name="List item" style="${F};display:flex;align-items:center;gap:16px;width:412px;height:72px;padding:0 24px 0 16px;background:${M.surface}">
  <div style="width:40px;height:40px;border-radius:50%;background:${M.primaryContainer};display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:500;color:${M.onPrimaryContainer}"><span>A</span></div>
  <div style="flex:1;display:flex;flex-direction:column;min-width:0">
    <p style="font-size:16px;letter-spacing:0.5px;color:${M.onSurface}">Ali Connors</p>
    <p style="font-size:14px;letter-spacing:0.25px;color:${M.onVariant}">Brunch this weekend?</p>
  </div>
  <span style="font-size:11px;font-weight:500;letter-spacing:0.5px;color:${M.onVariant}">10 min</span>
</div>`,
  },
  {
    id: "a-text-field",
    name: "Text field",
    group: "android",
    keywords: "input outlined",
    width: 380,
    height: 56,
    html: `<div data-name="Text field" style="${F};position:relative;width:380px;height:56px;border-radius:4px;border:1px solid ${M.outline};display:flex;align-items:center;padding:0 16px">
  <span style="position:absolute;left:12px;top:-9px;padding:0 4px;background:${M.surface};font-size:12px;letter-spacing:0.4px;color:${M.onVariant}">Email</span>
  <span style="font-size:16px;letter-spacing:0.5px;color:${M.onSurface}">ali@example.com</span>
</div>`,
  },
  {
    id: "a-button",
    name: "Filled button",
    group: "android",
    keywords: "primary",
    width: 120,
    height: 40,
    html: `<button data-name="Filled button" data-role="button" style="${F};display:flex;align-items:center;justify-content:center;width:120px;height:40px;padding:0 24px;border-radius:999px;background:${M.primary};color:${M.onPrimary};font-size:14px;font-weight:500;letter-spacing:0.1px">Get started</button>`,
  },
  {
    id: "a-dialog",
    name: "Dialog",
    group: "android",
    keywords: "alert confirm",
    width: 312,
    height: 196,
    html: `<div data-name="Dialog" data-role="dialog" style="${F};display:flex;flex-direction:column;gap:16px;width:312px;padding:24px;border-radius:28px;background:${M.containerHigh}">
  <h3 style="font-size:24px;font-weight:400;line-height:32px;color:${M.onSurface}">Discard draft?</h3>
  <p style="font-size:14px;line-height:20px;letter-spacing:0.25px;color:${M.onVariant}">Your message will not be saved and cannot be recovered.</p>
  <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:8px">
    <button style="display:flex;align-items:center;justify-content:center;height:40px;padding:0 12px;border-radius:999px;color:${M.primary};font-size:14px;font-weight:500">Cancel</button>
    <button style="display:flex;align-items:center;justify-content:center;height:40px;padding:0 12px;border-radius:999px;color:${M.primary};font-size:14px;font-weight:500">Discard</button>
  </div>
</div>`,
  },
];
