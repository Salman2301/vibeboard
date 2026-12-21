// The UI kit's Web group: marketing and app pieces for desktop frames (1280px sections): navbar, hero, feature grid,
// pricing table, footer, sidebar, data table, stat cards, a line chart drawn as svg, modal and form. Slate and indigo,
// Inter, an 8px grid with 24/32/64px section rhythm.
import type { KitItem } from "./index";
import { W, avatar, ic } from "./parts";

const F = `font-family:${W.font}`;

export function webNavbar(): string {
  return `<header data-name="Navbar" data-role="navigation" style="${F};display:flex;align-items:center;gap:40px;width:1280px;height:72px;padding:0 64px;background:#ffffff;border-bottom:1px solid ${W.line}">
  <div data-name="Logo" style="display:flex;align-items:center;gap:10px">
    <div style="width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg, #6366f1, #4338ca);display:flex;align-items:center;justify-content:center">${ic("zap", 16, "#ffffff", 2.4)}</div>
    <span style="font-size:18px;font-weight:700;letter-spacing:-0.4px;color:${W.ink}">Northwind</span>
  </div>
  <nav style="display:flex;gap:32px;flex:1">
    <a style="font-size:15px;font-weight:500;color:${W.text}">Product</a>
    <a style="font-size:15px;font-weight:500;color:${W.text}">Customers</a>
    <a style="font-size:15px;font-weight:500;color:${W.text}">Pricing</a>
    <a style="font-size:15px;font-weight:500;color:${W.text}">Docs</a>
  </nav>
  <div style="display:flex;align-items:center;gap:12px">
    <a style="font-size:15px;font-weight:500;color:${W.text};padding:0 8px">Sign in</a>
    <button data-role="button" style="display:flex;align-items:center;justify-content:center;height:40px;padding:0 18px;border-radius:10px;background:${W.ink};color:#ffffff;font-size:14px;font-weight:600">Start free trial</button>
  </div>
</header>`;
}

export function webHero(): string {
  return `<section data-name="Hero" style="${F};display:flex;flex-direction:column;align-items:center;gap:24px;width:1280px;padding:96px 64px 88px;background:linear-gradient(180deg, #f5f3ff 0%, #ffffff 100%);text-align:center">
  <div style="display:flex;align-items:center;gap:8px;height:32px;padding:0 6px 0 12px;border-radius:999px;background:#ffffff;border:1px solid ${W.border};box-shadow:${W.shadow}">
    <span style="font-size:13px;font-weight:500;color:${W.text}">New: AI-powered forecasts</span>
    <span style="display:flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;background:${W.primarySoft};color:${W.primary};font-size:12px;font-weight:600">Read more</span>
  </div>
  <h1 style="max-width:760px;font-size:64px;font-weight:700;line-height:1.05;letter-spacing:-2px;color:${W.ink}">Plan, track and ship your best work</h1>
  <p style="max-width:620px;font-size:20px;line-height:1.55;color:${W.muted}">Northwind brings roadmaps, sprints and releases into one calm workspace your whole team will actually enjoy.</p>
  <div style="display:flex;gap:12px;padding-top:8px">
    <button data-role="button" style="display:flex;align-items:center;gap:8px;height:52px;padding:0 24px;border-radius:12px;background:${W.primary};color:#ffffff;font-size:16px;font-weight:600;box-shadow:0 8px 20px -6px rgba(79,70,229,0.5)">Get started free${ic("arrow-right", 18, "#ffffff", 2.2)}</button>
    <button data-role="button" style="display:flex;align-items:center;gap:8px;height:52px;padding:0 24px;border-radius:12px;background:#ffffff;border:1px solid ${W.border};color:${W.ink};font-size:16px;font-weight:600">${ic("play", 18, W.ink, 2)}Watch demo</button>
  </div>
  <p style="font-size:13px;color:${W.faint}">Free for teams up to 10 · No credit card needed</p>
</section>`;
}

function feature(icon: string, title: string, body: string): string {
  return `<div data-name="${title}" style="display:flex;flex-direction:column;gap:12px;padding:28px;border-radius:16px;background:#ffffff;border:1px solid ${W.border}">
  <div style="width:44px;height:44px;border-radius:12px;background:${W.primarySoft};display:flex;align-items:center;justify-content:center">${ic(icon, 22, W.primary, 2)}</div>
  <h3 style="font-size:18px;font-weight:600;letter-spacing:-0.3px;color:${W.ink}">${title}</h3>
  <p style="font-size:15px;line-height:1.6;color:${W.muted}">${body}</p>
</div>`;
}

export function webFeatures(): string {
  return `<section data-name="Feature grid" style="${F};display:flex;flex-direction:column;gap:48px;width:1280px;padding:96px 64px;background:${W.subtle}">
  <div style="display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center">
    <p style="font-size:14px;font-weight:600;letter-spacing:0.5px;text-transform:uppercase;color:${W.primary}">Features</p>
    <h2 style="font-size:40px;font-weight:700;letter-spacing:-1px;color:${W.ink}">Everything your team needs</h2>
    <p style="max-width:560px;font-size:18px;line-height:1.55;color:${W.muted}">From the first idea to the release notes, without the tab overload.</p>
  </div>
  <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:24px">
    ${feature("layers", "Roadmaps", "Plan quarters on a timeline and see dependencies before they bite.")}
    ${feature("zap", "Sprints", "Run focused cycles with automatic rollover and honest burn-down charts.")}
    ${feature("bar-chart", "Insights", "Cycle time, throughput and focus, measured without spreadsheets.")}
    ${feature("users", "Team spaces", "Give every squad its own space while keeping one source of truth.")}
    ${feature("shield", "Permissions", "Granular roles, SSO and audit logs for when you grow up.")}
    ${feature("refresh", "Integrations", "Two-way sync with GitHub, Slack, Figma and 40 more tools.")}
  </div>
</section>`;
}

function plan(name: string, price: string, blurb: string, items: string[], featured = false): string {
  const fg = featured ? "#ffffff" : W.ink;
  const muted = featured ? "#c7d2fe" : W.muted;
  return `<div data-name="${name} plan" style="flex:1;display:flex;flex-direction:column;gap:24px;padding:32px;border-radius:20px;${featured ? `background:${W.ink};box-shadow:${W.shadowLg}` : `background:#ffffff;border:1px solid ${W.border}`}">
  <div style="display:flex;flex-direction:column;gap:8px">
    <div style="display:flex;align-items:center;justify-content:space-between"><h3 style="font-size:18px;font-weight:600;color:${fg}">${name}</h3>${featured ? `<span style="display:flex;align-items:center;height:24px;padding:0 10px;border-radius:999px;background:#4f46e5;color:#ffffff;font-size:12px;font-weight:600">Most popular</span>` : ""}</div>
    <p style="font-size:14px;line-height:1.5;color:${muted}">${blurb}</p>
  </div>
  <div style="display:flex;align-items:flex-end;gap:4px"><span style="font-size:44px;font-weight:700;letter-spacing:-1.5px;line-height:1;color:${fg}">${price}</span><span style="font-size:14px;color:${muted};padding-bottom:4px">/ user / month</span></div>
  <button data-role="button" style="display:flex;align-items:center;justify-content:center;height:44px;border-radius:10px;font-size:15px;font-weight:600;${featured ? `background:${W.primary};color:#ffffff` : `background:#ffffff;color:${W.ink};border:1px solid ${W.border}`}">${featured ? "Start free trial" : "Get started"}</button>
  <ul style="display:flex;flex-direction:column;gap:12px">
    ${items.map((t) => `<li style="display:flex;align-items:center;gap:10px">${ic("check", 18, featured ? "#a5b4fc" : W.primary, 2.4)}<span style="font-size:14px;color:${featured ? "#e0e7ff" : W.text}">${t}</span></li>`).join("")}
  </ul>
</div>`;
}

export function webPricing(): string {
  return `<section data-name="Pricing table" style="${F};display:flex;flex-direction:column;gap:48px;width:1280px;padding:96px 112px;background:#ffffff">
  <div style="display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center">
    <h2 style="font-size:40px;font-weight:700;letter-spacing:-1px;color:${W.ink}">Simple, honest pricing</h2>
    <p style="font-size:18px;color:${W.muted}">Start free. Upgrade when your team is ready.</p>
  </div>
  <div style="display:flex;gap:24px;align-items:stretch">
    ${plan("Starter", "$0", "For small teams getting organised.", ["Up to 10 members", "Unlimited projects", "Basic roadmaps"])}
    ${plan("Pro", "$12", "For growing teams that ship weekly.", ["Everything in Starter", "Sprints and insights", "Guest access", "Priority support"], true)}
    ${plan("Enterprise", "$29", "For organisations with advanced needs.", ["Everything in Pro", "SSO and SCIM", "Audit logs", "Dedicated manager"])}
  </div>
</section>`;
}

export function webFooter(): string {
  const col = (title: string, links: string[]) =>
    `<div style="display:flex;flex-direction:column;gap:14px"><h4 style="font-size:14px;font-weight:600;color:${W.ink}">${title}</h4>${links.map((l) => `<a style="font-size:14px;color:${W.muted}">${l}</a>`).join("")}</div>`;
  return `<footer data-name="Footer" style="${F};display:flex;flex-direction:column;gap:48px;width:1280px;padding:64px 64px 40px;background:#ffffff;border-top:1px solid ${W.border}">
  <div style="display:flex;justify-content:space-between">
    <div style="display:flex;flex-direction:column;gap:16px;max-width:280px">
      <div style="display:flex;align-items:center;gap:10px"><div style="width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg, #6366f1, #4338ca);display:flex;align-items:center;justify-content:center">${ic("zap", 16, "#ffffff", 2.4)}</div><span style="font-size:18px;font-weight:700;letter-spacing:-0.4px;color:${W.ink}">Northwind</span></div>
      <p style="font-size:14px;line-height:1.6;color:${W.muted}">The calm workspace for teams that ship.</p>
    </div>
    <div style="display:flex;gap:80px">
      ${col("Product", ["Features", "Pricing", "Changelog", "Roadmap"])}
      ${col("Company", ["About", "Careers", "Blog", "Press"])}
      ${col("Resources", ["Docs", "Guides", "Community", "Status"])}
    </div>
  </div>
  <div style="display:flex;justify-content:space-between;align-items:center;padding-top:24px;border-top:1px solid ${W.line}">
    <p style="font-size:13px;color:${W.faint}">© 2026 Northwind Labs, Inc.</p>
    <div style="display:flex;gap:16px">${ic("globe", 18, W.faint, 2)}${ic("mail", 18, W.faint, 2)}${ic("message-circle", 18, W.faint, 2)}</div>
  </div>
</footer>`;
}

function navRow(icon: string, label: string, active = false, count = ""): string {
  return `<div data-name="${label}" style="display:flex;align-items:center;gap:10px;height:36px;padding:0 10px;border-radius:8px;${active ? `background:#ffffff;box-shadow:${W.shadow};color:${W.ink}` : `color:${W.muted}`}">${ic(icon, 18, active ? W.primary : W.faint, 2)}<span style="flex:1;font-size:14px;font-weight:${active ? 600 : 500}">${label}</span>${count ? `<span style="font-size:12px;font-weight:600;color:${W.faint}">${count}</span>` : ""}</div>`;
}

export function webSidebar(height = 832): string {
  return `<aside data-name="Sidebar" data-role="sidebar" style="${F};display:flex;flex-direction:column;gap:24px;width:248px;height:${height}px;padding:20px 12px;background:${W.subtle};border-right:1px solid ${W.border};flex-shrink:0">
  <div style="display:flex;align-items:center;gap:10px;padding:0 8px">
    <div style="width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg, #6366f1, #4338ca);display:flex;align-items:center;justify-content:center">${ic("zap", 16, "#ffffff", 2.4)}</div>
    <span style="flex:1;font-size:15px;font-weight:700;letter-spacing:-0.3px;color:${W.ink}">Northwind</span>
    ${ic("chevron-down", 16, W.faint, 2)}
  </div>
  <nav style="display:flex;flex-direction:column;gap:2px">
    ${navRow("home", "Overview", true)}
    ${navRow("bar-chart", "Analytics")}
    ${navRow("users", "Customers", false, "1.2k")}
    ${navRow("credit-card", "Billing")}
    ${navRow("file-text", "Reports")}
  </nav>
  <div style="display:flex;flex-direction:column;gap:2px">
    <p style="padding:0 10px 6px;font-size:12px;font-weight:600;color:${W.faint}">Teams</p>
    <div style="display:flex;align-items:center;gap:10px;height:32px;padding:0 10px;color:${W.muted}"><div style="width:8px;height:8px;border-radius:3px;background:#22c55e"></div><span style="font-size:14px;font-weight:500">Growth</span></div>
    <div style="display:flex;align-items:center;gap:10px;height:32px;padding:0 10px;color:${W.muted}"><div style="width:8px;height:8px;border-radius:3px;background:#f59e0b"></div><span style="font-size:14px;font-weight:500">Platform</span></div>
  </div>
  <div style="flex:1"></div>
  <div style="display:flex;align-items:center;gap:10px;padding:8px;border-radius:10px">
    ${avatar("MS", 32)}
    <div style="flex:1;display:flex;flex-direction:column;min-width:0"><p style="font-size:13px;font-weight:600;color:${W.ink}">Maya Singh</p><p style="font-size:12px;color:${W.muted}">maya@northwind.io</p></div>
    ${ic("settings", 18, W.faint, 2)}
  </div>
</aside>`;
}

function stat(label: string, value: string, delta: string, up = true): string {
  return `<div data-name="${label}" style="flex:1;display:flex;flex-direction:column;gap:10px;padding:20px;border-radius:14px;background:#ffffff;border:1px solid ${W.border}">
  <p style="font-size:13px;font-weight:500;color:${W.muted}">${label}</p>
  <div style="display:flex;align-items:flex-end;gap:10px"><span style="font-size:28px;font-weight:700;letter-spacing:-0.8px;line-height:1;color:${W.ink}">${value}</span>
  <span style="display:flex;align-items:center;gap:2px;height:22px;padding:0 6px;border-radius:6px;font-size:12px;font-weight:600;${up ? `background:${W.successSoft};color:#15803d` : `background:${W.dangerSoft};color:#b91c1c`}">${ic(up ? "trending-up" : "arrow-down", 14, "currentColor", 2.2)}${delta}</span></div>
</div>`;
}

export function webStats(width = 960): string {
  return `<div data-name="Stat cards" style="${F};display:flex;gap:16px;width:${width}px">
  ${stat("Revenue", "$48,290", "12.5%")}
  ${stat("Active users", "8,421", "4.1%")}
  ${stat("Conversion", "3.24%", "0.4%", false)}
  ${stat("Avg. order", "$62.10", "2.3%")}
</div>`;
}

export function webChart(width = 560, height = 300): string {
  const w = width - 48;
  const h = height - 104;
  const pts = [0.62, 0.55, 0.6, 0.42, 0.48, 0.35, 0.4, 0.28, 0.32, 0.2, 0.24, 0.12];
  const step = w / (pts.length - 1);
  const coords = pts.map((p, i) => `${Math.round(i * step)},${Math.round(p * h)}`);
  const line = `M${coords.join(" L")}`;
  const area = `${line} L${w},${h} L0,${h} Z`;
  const grid = [0.25, 0.5, 0.75].map((g) => `<line x1="0" y1="${Math.round(g * h)}" x2="${w}" y2="${Math.round(g * h)}" stroke="#eef2f6" stroke-width="1"/>`).join("");
  return `<div data-name="Line chart" data-role="chart" style="${F};display:flex;flex-direction:column;gap:16px;width:${width}px;height:${height}px;padding:24px;border-radius:14px;background:#ffffff;border:1px solid ${W.border}">
  <div style="display:flex;justify-content:space-between;align-items:flex-start">
    <div style="display:flex;flex-direction:column;gap:4px"><p style="font-size:14px;font-weight:600;color:${W.ink}">Revenue</p><p style="font-size:13px;color:${W.muted}">Last 12 months</p></div>
    <div style="display:flex;padding:2px;border-radius:8px;background:#f1f5f9"><span style="padding:4px 10px;border-radius:6px;background:#ffffff;font-size:12px;font-weight:600;color:${W.ink};box-shadow:${W.shadow}">12M</span><span style="padding:4px 10px;font-size:12px;font-weight:500;color:${W.muted}">30D</span><span style="padding:4px 10px;font-size:12px;font-weight:500;color:${W.muted}">7D</span></div>
  </div>
  <svg data-name="Chart" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none" xmlns="http://www.w3.org/2000/svg" style="width:${w}px;height:${h}px;overflow:visible">
    <defs><linearGradient id="dzl-area" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6366f1" stop-opacity="0.22"/><stop offset="1" stop-color="#6366f1" stop-opacity="0"/></linearGradient></defs>
    ${grid}
    <path d="${area}" fill="url(#dzl-area)"/>
    <path d="${line}" stroke="#4f46e5" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${coords[coords.length - 1]!.split(",")[0]}" cy="${coords[coords.length - 1]!.split(",")[1]}" r="4.5" fill="#ffffff" stroke="#4f46e5" stroke-width="2.5"/>
  </svg>
</div>`;
}

function row(name: string, email: string, status: [string, string, string], plan: string, amount: string, initials: string, colors: [string, string, string]): string {
  return `<div data-name="Row" style="display:flex;align-items:center;height:52px;flex-shrink:0;padding:0 20px;border-top:1px solid ${W.line}">
  <div style="flex:2.2;display:flex;align-items:center;gap:12px;min-width:0">${avatar(initials, 32, colors[0], colors[1], colors[2])}<div style="display:flex;flex-direction:column;min-width:0"><p style="font-size:14px;font-weight:600;color:${W.ink}">${name}</p><p style="font-size:13px;color:${W.muted}">${email}</p></div></div>
  <div style="flex:1"><span style="display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 8px;border-radius:999px;background:${status[1]};color:${status[2]};font-size:12px;font-weight:600">${status[0]}</span></div>
  <p style="flex:1;font-size:14px;color:${W.text}">${plan}</p>
  <p style="flex:1;font-size:14px;font-weight:500;color:${W.ink};text-align:right">${amount}</p>
</div>`;
}

export function webTable(width = 760, rows = 4): string {
  const th = (t: string, flex: string, right = false) => `<p style="flex:${flex};font-size:12px;font-weight:600;color:${W.muted};${right ? "text-align:right" : ""}">${t}</p>`;
  return `<div data-name="Data table" data-role="table" style="${F};display:flex;flex-direction:column;width:${width}px;border-radius:14px;background:#ffffff;border:1px solid ${W.border};overflow:hidden">
  <div style="display:flex;align-items:center;justify-content:space-between;padding:16px 20px">
    <p style="font-size:15px;font-weight:600;color:${W.ink}">Recent customers</p>
    <div style="display:flex;align-items:center;gap:6px;height:32px;padding:0 10px;border-radius:8px;border:1px solid ${W.border};color:${W.text}">${ic("filter", 14, W.muted, 2)}<span style="font-size:13px;font-weight:500">Filter</span></div>
  </div>
  <div style="display:flex;align-items:center;height:36px;flex-shrink:0;padding:0 20px;background:${W.subtle};border-top:1px solid ${W.line}">${th("Customer", "2.2")}${th("Status", "1")}${th("Plan", "1")}${th("Amount", "1", true)}</div>
  ${row("Olivia Martin", "olivia@acme.com", ["Paid", W.successSoft, "#15803d"], "Pro", "$1,999.00", "OM", ["#fde68a", "#fbbf24", "#78350f"])}
  ${row("Jackson Lee", "jackson@lee.dev", ["Pending", W.warnSoft, W.warn], "Starter", "$39.00", "JL", ["#bae6fd", "#38bdf8", "#0c4a6e"])}
  ${row("Isabella Nguyen", "bella@nguyen.co", ["Paid", W.successSoft, "#15803d"], "Enterprise", "$4,299.00", "IN", ["#fbcfe8", "#f472b6", "#831843"])}
  ${rows < 4 ? "" : row("William Kim", "will@kim.studio", ["Refunded", "#f1f5f9", W.muted], "Pro", "$99.00", "WK", ["#bbf7d0", "#4ade80", "#14532d"])}
</div>`;
}

export const WEB_KIT: KitItem[] = [
  { id: "w-navbar", name: "Navbar", group: "web", keywords: "header navigation menu", width: 1280, height: 72, fill: true, dock: "top", html: webNavbar() },
  { id: "w-hero", name: "Hero", group: "web", keywords: "landing headline", width: 1280, height: 520, fill: true, html: webHero() },
  { id: "w-features", name: "Feature grid", group: "web", keywords: "benefits cards", width: 1280, height: 640, fill: true, html: webFeatures() },
  { id: "w-pricing", name: "Pricing table", group: "web", keywords: "plans tiers", width: 1280, height: 720, fill: true, html: webPricing() },
  { id: "w-footer", name: "Footer", group: "web", keywords: "links bottom", width: 1280, height: 300, fill: true, dock: "bottom", html: webFooter() },
  { id: "w-sidebar", name: "Sidebar", group: "web", keywords: "navigation app menu", width: 248, height: 832, html: webSidebar() },
  { id: "w-table", name: "Data table", group: "web", keywords: "rows list grid", width: 760, height: 340, html: webTable() },
  { id: "w-stats", name: "Stat cards", group: "web", keywords: "kpi metrics numbers", width: 960, height: 104, html: webStats() },
  { id: "w-chart", name: "Line chart", group: "web", keywords: "graph analytics svg", width: 560, height: 300, html: webChart() },
  {
    id: "w-modal",
    name: "Modal",
    group: "web",
    keywords: "dialog popup",
    width: 440,
    height: 268,
    html: `<div data-name="Modal" data-role="dialog" style="${F};display:flex;flex-direction:column;width:440px;border-radius:16px;background:#ffffff;box-shadow:0 24px 48px -12px rgba(15,23,42,0.25), 0 0 0 1px rgba(15,23,42,0.05)">
  <div style="display:flex;gap:16px;padding:24px 24px 0">
    <div style="width:40px;height:40px;border-radius:50%;background:${W.dangerSoft};display:flex;align-items:center;justify-content:center;flex-shrink:0">${ic("trash", 20, W.danger, 2)}</div>
    <div style="flex:1;display:flex;flex-direction:column;gap:6px">
      <h3 style="font-size:17px;font-weight:600;letter-spacing:-0.2px;color:${W.ink}">Delete workspace?</h3>
      <p style="font-size:14px;line-height:1.55;color:${W.muted}">All projects, files and history in Acme Inc. will be removed for everyone. This cannot be undone.</p>
    </div>
    ${ic("x", 18, W.faint, 2)}
  </div>
  <div style="display:flex;justify-content:flex-end;gap:12px;padding:24px;margin-top:8px;background:${W.subtle};border-top:1px solid ${W.line};border-radius:0 0 16px 16px">
    <button style="display:flex;align-items:center;justify-content:center;height:40px;padding:0 16px;border-radius:10px;background:#ffffff;border:1px solid ${W.border};color:${W.ink};font-size:14px;font-weight:600">Cancel</button>
    <button style="display:flex;align-items:center;justify-content:center;height:40px;padding:0 16px;border-radius:10px;background:${W.danger};color:#ffffff;font-size:14px;font-weight:600">Delete workspace</button>
  </div>
</div>`,
  },
  {
    id: "w-form",
    name: "Form",
    group: "web",
    keywords: "contact inputs fields",
    width: 400,
    height: 420,
    html: `<form data-name="Form" data-role="form" style="${F};display:flex;flex-direction:column;gap:20px;width:400px;padding:28px;border-radius:16px;background:#ffffff;border:1px solid ${W.border};box-shadow:${W.shadow}">
  <div style="display:flex;flex-direction:column;gap:4px"><h3 style="font-size:18px;font-weight:600;letter-spacing:-0.3px;color:${W.ink}">Contact sales</h3><p style="font-size:14px;color:${W.muted}">We reply within one business day.</p></div>
  <div style="display:flex;gap:12px">
    <label style="flex:1;display:flex;flex-direction:column;gap:6px"><span style="font-size:13px;font-weight:500;color:${W.text}">First name</span><input placeholder="Maya" style="height:40px;padding:0 12px;border-radius:10px;border:1px solid ${W.border};font-size:14px"></label>
    <label style="flex:1;display:flex;flex-direction:column;gap:6px"><span style="font-size:13px;font-weight:500;color:${W.text}">Last name</span><input placeholder="Singh" style="height:40px;padding:0 12px;border-radius:10px;border:1px solid ${W.border};font-size:14px"></label>
  </div>
  <label style="display:flex;flex-direction:column;gap:6px"><span style="font-size:13px;font-weight:500;color:${W.text}">Work email</span><input type="email" placeholder="maya@company.com" style="height:40px;padding:0 12px;border-radius:10px;border:1px solid ${W.border};font-size:14px"></label>
  <label style="display:flex;flex-direction:column;gap:6px"><span style="font-size:13px;font-weight:500;color:${W.text}">Message</span><textarea placeholder="Tell us about your team" style="height:88px;padding:10px 12px;border-radius:10px;border:1px solid ${W.border};font-size:14px"></textarea></label>
  <button data-role="button" style="display:flex;align-items:center;justify-content:center;height:44px;border-radius:10px;background:${W.primary};color:#ffffff;font-size:15px;font-weight:600">Send message</button>
</form>`,
  },
];
