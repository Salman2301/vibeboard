// The UI kit's iOS group: Human Interface pieces at iPhone 16 Pro width (402px): status bar, large-title navigation
// bar, tab bar, grouped list, segmented control, bottom sheet, action button, search bar and alert. System colours,
// the SF type scale (34 large title, 17 body, 13 footnote) and iOS radii.
import type { KitItem } from "./index";
import { I, homeIndicator, ic, iosStatusBar, iosTabBar } from "./parts";

const F = `font-family:${I.font}`;

function settingsRow(icon: string, bg: string, label: string, value = "", last = false): string {
  return `<div data-name="${label}" style="display:flex;align-items:center;gap:12px;min-height:44px;padding-left:16px">
  <div style="width:29px;height:29px;border-radius:7px;background:${bg};display:flex;align-items:center;justify-content:center;flex-shrink:0">${ic(icon, 18, "#ffffff", 2)}</div>
  <div style="flex:1;display:flex;align-items:center;gap:6px;min-height:44px;padding-right:16px;${last ? "" : `border-bottom:0.5px solid ${I.separator}`}">
    <span style="flex:1;font-size:17px;color:${I.label};letter-spacing:-0.4px">${label}</span>
    ${value ? `<span style="font-size:17px;color:${I.secondary};letter-spacing:-0.4px">${value}</span>` : ""}
    ${ic("chevron-right", 16, I.tertiary, 2.6)}
  </div>
</div>`;
}

export const IOS_KIT: KitItem[] = [
  {
    id: "i-status-bar",
    name: "Status bar",
    group: "ios",
    width: 402,
    height: 54,
    fill: true,
    dock: "top",
    html: iosStatusBar().replace('style="display:flex', 'style="width:402px;background:transparent;display:flex'),
  },
  {
    id: "i-nav-large",
    name: "Large title bar",
    group: "ios",
    keywords: "navigation header title",
    width: 402,
    height: 96,
    fill: true,
    dock: "top",
    html: `<header data-name="Navigation bar" data-role="navigation bar" style="${F};display:flex;flex-direction:column;width:402px;height:96px;background:#ffffff">
  <div style="display:flex;align-items:center;justify-content:space-between;height:44px;padding:0 16px">
    <span style="font-size:17px;color:${I.blue};letter-spacing:-0.4px">Edit</span>
    <div style="display:flex;align-items:center;gap:20px">${ic("search", 22, I.blue, 2.2)}${ic("plus", 24, I.blue, 2.2)}</div>
  </div>
  <h1 style="padding:2px 16px 0;font-size:34px;font-weight:700;letter-spacing:0.4px;line-height:41px;color:${I.label}">Library</h1>
</header>`,
  },
  {
    id: "i-nav-inline",
    name: "Navigation bar",
    group: "ios",
    keywords: "back title header",
    width: 402,
    height: 44,
    fill: true,
    dock: "top",
    html: `<header data-name="Navigation bar" data-role="navigation bar" style="${F};display:flex;align-items:center;justify-content:space-between;width:402px;height:44px;padding:0 8px;background:rgba(249,249,249,0.94);border-bottom:0.5px solid rgba(0,0,0,0.18)">
  <div data-link-to="back" style="display:flex;align-items:center;gap:2px;width:96px;color:${I.blue}">${ic("chevron-left", 24, I.blue, 2.6)}<span style="font-size:17px;letter-spacing:-0.4px">Back</span></div>
  <h2 style="font-size:17px;font-weight:600;letter-spacing:-0.4px;color:${I.label}">Details</h2>
  <div style="width:96px;display:flex;justify-content:flex-end;padding-right:8px"><span style="font-size:17px;font-weight:600;color:${I.blue};letter-spacing:-0.4px">Done</span></div>
</header>`,
  },
  {
    id: "i-tab-bar",
    name: "Tab bar",
    group: "ios",
    keywords: "bottom navigation tabs",
    width: 402,
    height: 84,
    fill: true,
    dock: "bottom",
    html: iosTabBar([["home", "Home"], ["search", "Search"], ["heart", "Saved"], ["user", "Profile"]], 0).replace('style="display:flex;flex-direction:column', 'style="width:402px;height:84px;display:flex;flex-direction:column'),
  },
  {
    id: "i-grouped-list",
    name: "Grouped list",
    group: "ios",
    keywords: "settings table inset cells",
    width: 402,
    height: 214,
    fill: true,
    html: `<section data-name="Grouped list" data-role="list" style="${F};display:flex;flex-direction:column;gap:7px;width:402px;padding:16px 16px 20px;background:${I.grouped}">
  <h3 style="padding:0 16px;font-size:13px;font-weight:400;text-transform:uppercase;letter-spacing:-0.1px;color:#6d6d72">General</h3>
  <div data-name="Group" style="display:flex;flex-direction:column;border-radius:10px;background:#ffffff;overflow:hidden">
    ${settingsRow("bell", I.red, "Notifications")}
    ${settingsRow("moon", I.indigo, "Focus", "Off")}
    ${settingsRow("clock", I.indigo, "Screen Time", "", true)}
  </div>
  <p style="padding:0 16px;font-size:13px;line-height:18px;color:#6d6d72">Choose how and when you hear from the app.</p>
</section>`,
  },
  {
    id: "i-segmented",
    name: "Segmented control",
    group: "ios",
    keywords: "picker tabs",
    width: 370,
    height: 32,
    html: `<div data-name="Segmented control" data-role="segmented control" style="${F};display:flex;width:370px;height:32px;padding:2px;border-radius:9px;background:${I.fill}">
  <div style="flex:1;display:flex;align-items:center;justify-content:center;border-radius:7px;background:#ffffff;box-shadow:0 3px 8px rgba(0,0,0,0.12), 0 3px 1px rgba(0,0,0,0.04);font-size:13px;font-weight:600;color:${I.label}"><span>Day</span></div>
  <div style="flex:1;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:500;color:${I.label}"><span>Week</span></div>
  <div style="flex:1;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:500;color:${I.label}"><span>Month</span></div>
  <div style="flex:1;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:500;color:${I.label}"><span>Year</span></div>
</div>`,
  },
  {
    id: "i-sheet",
    name: "Bottom sheet",
    group: "ios",
    keywords: "modal drawer share",
    width: 402,
    height: 330,
    fill: true,
    dock: "bottom",
    html: `<section data-name="Bottom sheet" data-role="sheet" style="${F};display:flex;flex-direction:column;width:402px;height:330px;border-radius:38px 38px 0 0;background:#ffffff;box-shadow:0 -8px 40px rgba(0,0,0,0.12)">
  <div style="display:flex;justify-content:center;padding-top:6px"><div style="width:36px;height:5px;border-radius:3px;background:#c7c7cc"></div></div>
  <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 20px 8px">
    <h2 style="font-size:20px;font-weight:700;letter-spacing:-0.4px;color:${I.label}">Share trip</h2>
    <div style="width:30px;height:30px;border-radius:50%;background:${I.fill};display:flex;align-items:center;justify-content:center">${ic("x", 16, I.gray, 2.6)}</div>
  </div>
  <p style="padding:0 20px;font-size:15px;line-height:20px;color:${I.secondary}">Anyone with the link can see the itinerary and add their own plans.</p>
  <div style="display:flex;gap:16px;padding:20px 20px 0">
    <div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:6px"><div style="width:56px;height:56px;border-radius:16px;background:${I.green};display:flex;align-items:center;justify-content:center">${ic("message-circle", 26, "#ffffff", 2)}</div><span style="font-size:11px;color:${I.label}">Messages</span></div>
    <div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:6px"><div style="width:56px;height:56px;border-radius:16px;background:${I.blue};display:flex;align-items:center;justify-content:center">${ic("mail", 26, "#ffffff", 2)}</div><span style="font-size:11px;color:${I.label}">Mail</span></div>
    <div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:6px"><div style="width:56px;height:56px;border-radius:16px;background:${I.fill};display:flex;align-items:center;justify-content:center">${ic("link", 24, I.label, 2)}</div><span style="font-size:11px;color:${I.label}">Copy link</span></div>
    <div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:6px"><div style="width:56px;height:56px;border-radius:16px;background:${I.fill};display:flex;align-items:center;justify-content:center">${ic("more-horizontal", 24, I.label, 2.4)}</div><span style="font-size:11px;color:${I.label}">More</span></div>
  </div>
  <div style="flex:1"></div>
  <div style="padding:0 20px"><button style="display:flex;align-items:center;justify-content:center;width:100%;height:50px;border-radius:14px;background:${I.blue};color:#ffffff;font-size:17px;font-weight:600;letter-spacing:-0.4px">Send invite</button></div>
  ${homeIndicator()}
</section>`,
  },
  {
    id: "i-button",
    name: "Action button",
    group: "ios",
    keywords: "primary filled large",
    width: 370,
    height: 50,
    html: `<button data-name="Action button" data-role="button" style="${F};display:flex;align-items:center;justify-content:center;gap:8px;width:370px;height:50px;border-radius:14px;background:${I.blue};color:#ffffff;font-size:17px;font-weight:600;letter-spacing:-0.4px">Continue</button>`,
  },
  {
    id: "i-button-tinted",
    name: "Tinted button",
    group: "ios",
    keywords: "secondary gray",
    width: 370,
    height: 50,
    html: `<button data-name="Tinted button" data-role="button" style="${F};display:flex;align-items:center;justify-content:center;gap:8px;width:370px;height:50px;border-radius:14px;background:rgba(0,122,255,0.12);color:${I.blue};font-size:17px;font-weight:600;letter-spacing:-0.4px">Not now</button>`,
  },
  {
    id: "i-search",
    name: "Search bar",
    group: "ios",
    keywords: "search field",
    width: 370,
    height: 36,
    html: `<div data-name="Search bar" data-role="search" style="${F};display:flex;align-items:center;gap:6px;width:370px;height:36px;padding:0 8px;border-radius:10px;background:${I.fill}">${ic("search", 17, I.gray, 2.4)}<span style="flex:1;font-size:17px;color:${I.gray};letter-spacing:-0.4px">Search</span>${ic("mic", 17, I.gray, 2.2)}</div>`,
  },
  {
    id: "i-alert",
    name: "Alert",
    group: "ios",
    keywords: "dialog confirm",
    width: 270,
    height: 146,
    html: `<div data-name="Alert" data-role="alert" style="${F};display:flex;flex-direction:column;width:270px;border-radius:14px;background:rgba(242,242,242,0.97);overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,0.2)">
  <div style="display:flex;flex-direction:column;gap:4px;padding:19px 16px 16px;text-align:center">
    <h3 style="font-size:17px;font-weight:600;letter-spacing:-0.4px;color:${I.label}">Delete this list?</h3>
    <p style="font-size:13px;line-height:18px;color:${I.label}">Its 12 items will be removed from all your devices.</p>
  </div>
  <div style="display:flex;border-top:0.5px solid rgba(60,60,67,0.29)">
    <div style="flex:1;height:44px;display:flex;align-items:center;justify-content:center;border-right:0.5px solid rgba(60,60,67,0.29);font-size:17px;color:${I.blue}"><span>Cancel</span></div>
    <div style="flex:1;height:44px;display:flex;align-items:center;justify-content:center;font-size:17px;font-weight:600;color:${I.red}"><span>Delete</span></div>
  </div>
</div>`,
  },
  {
    id: "i-switch-row",
    name: "Switch row",
    group: "ios",
    keywords: "toggle cell setting",
    width: 370,
    height: 44,
    html: `<div data-name="Switch row" style="${F};display:flex;align-items:center;justify-content:space-between;width:370px;height:44px;padding:0 16px;border-radius:10px;background:#ffffff">
  <span style="font-size:17px;letter-spacing:-0.4px;color:${I.label}">Airplane Mode</span>
  <div data-name="Switch" data-role="switch" style="width:51px;height:31px;border-radius:999px;background:${I.green};padding:2px;display:flex;justify-content:flex-end"><div style="width:27px;height:27px;border-radius:50%;background:#ffffff;box-shadow:0 3px 8px rgba(0,0,0,0.15), 0 3px 1px rgba(0,0,0,0.06)"></div></div>
</div>`,
  },
];
