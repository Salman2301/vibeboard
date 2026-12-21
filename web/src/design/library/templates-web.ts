// Web screen templates (1280px wide): landing page, pricing, dashboard (sidebar, stats, chart, table), settings and
// sign in. Built from the Web kit's sections so the pieces and the screens look alike.
import type { TemplateItem } from "./index";
import { W, avatar, ic } from "./parts";
import { webChart, webFeatures, webFooter, webHero, webNavbar, webPricing, webSidebar, webStats, webTable } from "./kit-web";

const F = `font-family:${W.font}`;

const root = (name: string, width: number, height: number, bg: string, inner: string, row = false) =>
  `<div data-name="${name}" style="${F};position:relative;display:flex;flex-direction:${row ? "row" : "column"};width:${width}px;height:${height}px;background:${bg};overflow:hidden;color:${W.ink}">${inner}</div>`;

const logos = `<section data-name="Logos" style="display:flex;flex-direction:column;align-items:center;gap:24px;padding:16px 64px 72px;background:#ffffff">
  <p style="font-size:14px;font-weight:500;color:${W.faint}">Trusted by 4,000+ product teams</p>
  <div style="display:flex;align-items:center;gap:56px;color:#94a3b8">
    ${[["layers", "Stackline"], ["globe", "Orbital"], ["zap", "Voltage"], ["leaf", "Evergreen"], ["target", "Bullseye"]].map(([i, n]) => `<div style="display:flex;align-items:center;gap:8px">${ic(i!, 22, "#94a3b8", 2)}<span style="font-size:20px;font-weight:700;letter-spacing:-0.5px">${n}</span></div>`).join("")}
  </div>
</section>`;

const cta = `<section data-name="Call to action" style="display:flex;padding:0 64px 96px;background:${W.subtle}">
  <div style="flex:1;display:flex;align-items:center;justify-content:space-between;gap:40px;padding:56px 64px;border-radius:28px;background:linear-gradient(135deg, #312e81 0%, #4f46e5 60%, #7c3aed 100%);box-shadow:0 24px 48px -20px rgba(79,70,229,0.6)">
    <div style="display:flex;flex-direction:column;gap:12px;max-width:560px"><h2 style="font-size:36px;font-weight:700;letter-spacing:-1px;line-height:1.15;color:#ffffff">Ready to bring calm to your roadmap?</h2><p style="font-size:17px;line-height:1.55;color:#c7d2fe">Join 4,000 teams who plan less and ship more.</p></div>
    <div style="display:flex;gap:12px">
      <button data-role="button" style="display:flex;align-items:center;justify-content:center;height:52px;padding:0 24px;border-radius:12px;background:#ffffff;color:${W.ink};font-size:16px;font-weight:600">Start free trial</button>
      <button data-role="button" style="display:flex;align-items:center;justify-content:center;height:52px;padding:0 24px;border-radius:12px;background:rgba(255,255,255,0.12);color:#ffffff;font-size:16px;font-weight:600;border:1px solid rgba(255,255,255,0.25)">Talk to sales</button>
    </div>
  </div>
</section>`;

const landing = root("Landing page", 1280, 2296, "#ffffff", `${webNavbar()}${webHero()}${logos}${webFeatures()}${cta}${webFooter()}`);

const faq = (q: string, a: string, open = false) => `<div data-name="Question" style="display:flex;flex-direction:column;gap:10px;padding:20px 0;border-bottom:1px solid ${W.border}">
  <div style="display:flex;align-items:center;justify-content:space-between"><h4 style="font-size:16px;font-weight:600;color:${W.ink}">${q}</h4>${ic(open ? "minus" : "plus", 18, W.muted, 2)}</div>
  ${open ? `<p style="font-size:15px;line-height:1.6;color:${W.muted}">${a}</p>` : ""}
</div>`;

const pricing = root(
  "Pricing",
  1280,
  1216,
  "#ffffff",
  `${webNavbar()}${webPricing()}
  <section data-name="FAQ" style="display:flex;gap:80px;padding:32px 112px 96px;background:#ffffff">
    <div style="width:320px;display:flex;flex-direction:column;gap:12px"><h2 style="font-size:32px;font-weight:700;letter-spacing:-0.8px">Questions, answered</h2><p style="font-size:16px;line-height:1.55;color:${W.muted}">Can't find what you need? <a style="font-weight:600;color:${W.primary}">Write to us</a>.</p></div>
    <div style="flex:1;display:flex;flex-direction:column">
      ${faq("Can I change plans later?", "Yes. Upgrade or downgrade at any time and we prorate the difference on your next invoice.", true)}
      ${faq("Do you offer discounts for non-profits?", "")}
      ${faq("What happens when my trial ends?", "")}
      ${faq("Is my data secure?", "")}
    </div>
  </section>`,
);

const dashboard = root(
  "Dashboard",
  1280,
  832,
  "#ffffff",
  `${webSidebar(832)}
  <main style="flex:1;display:flex;flex-direction:column;gap:24px;padding:28px 32px;background:#ffffff;overflow:hidden">
    <header style="display:flex;align-items:center;justify-content:space-between">
      <div style="display:flex;flex-direction:column;gap:4px"><h1 style="font-size:24px;font-weight:700;letter-spacing:-0.6px">Overview</h1><p style="font-size:14px;color:${W.muted}">Here's what happened this month.</p></div>
      <div style="display:flex;align-items:center;gap:10px">
        <div style="display:flex;align-items:center;gap:8px;width:240px;height:38px;padding:0 12px;border-radius:10px;border:1px solid ${W.border};color:${W.faint}">${ic("search", 16, W.faint, 2)}<span style="font-size:14px">Search</span></div>
        <div style="display:flex;align-items:center;gap:8px;height:38px;padding:0 12px;border-radius:10px;border:1px solid ${W.border};color:${W.text}">${ic("calendar", 16, W.muted, 2)}<span style="font-size:14px;font-weight:500">Dec 2026</span></div>
        <button data-role="button" style="display:flex;align-items:center;gap:6px;height:38px;padding:0 14px;border-radius:10px;background:${W.primary};color:#ffffff;font-size:14px;font-weight:600">${ic("download", 16, "#ffffff", 2.2)}<span>Export</span></button>
      </div>
    </header>
    ${webStats(968).replace("width:968px", "width:100%")}
    <div style="display:flex;gap:16px">
      ${webChart(600, 264).replace('width:600px;height:264px', 'flex:1;height:264px')}
      <section data-name="Top channels" style="width:352px;display:flex;flex-direction:column;gap:16px;padding:24px;border-radius:14px;border:1px solid ${W.border}">
        <p style="font-size:14px;font-weight:600">Top channels</p>
        ${[["Organic search", "42%", "#4f46e5"], ["Direct", "27%", "#818cf8"], ["Referral", "18%", "#a5b4fc"], ["Social", "13%", "#c7d2fe"]].map(([n, v, c]) => `<div style="display:flex;flex-direction:column;gap:8px"><div style="display:flex;justify-content:space-between;font-size:13px"><span style="color:${W.text}">${n}</span><span style="font-weight:600">${v}</span></div><div style="height:8px;border-radius:4px;background:#f1f5f9"><div style="width:${v};height:8px;border-radius:4px;background:${c}"></div></div></div>`).join("")}
      </section>
    </div>
    ${webTable(968, 3).replace("width:968px", "width:100%")}
  </main>`,
  true,
);

const setField = (label: string, value: string, hint = "") => `<div data-name="${label}" style="display:flex;gap:32px;padding:20px 0;border-top:1px solid ${W.line}">
  <div style="width:240px;display:flex;flex-direction:column;gap:4px"><p style="font-size:14px;font-weight:600">${label}</p>${hint ? `<p style="font-size:13px;line-height:1.5;color:${W.muted}">${hint}</p>` : ""}</div>
  <input value="${value}" style="flex:1;max-width:420px;height:40px;padding:0 12px;border-radius:10px;border:1px solid ${W.border};font-size:14px;color:${W.ink}">
</div>`;

const toggleRow = (label: string, hint: string, on: boolean) => `<div data-name="${label}" style="display:flex;align-items:center;gap:24px;padding:16px 0;border-top:1px solid ${W.line}">
  <div style="flex:1;display:flex;flex-direction:column;gap:2px"><p style="font-size:14px;font-weight:600">${label}</p><p style="font-size:13px;color:${W.muted}">${hint}</p></div>
  <div data-role="switch" style="width:40px;height:24px;border-radius:999px;padding:2px;display:flex;${on ? `justify-content:flex-end;background:${W.primary}` : "background:#e2e8f0"}"><div style="width:20px;height:20px;border-radius:50%;background:#ffffff;box-shadow:0 1px 2px rgba(15,23,42,0.2)"></div></div>
</div>`;

const settings = root(
  "Settings",
  1280,
  832,
  "#ffffff",
  `${webSidebar(832)}
  <main style="flex:1;display:flex;flex-direction:column;padding:32px 48px;overflow:hidden">
    <h1 style="font-size:24px;font-weight:700;letter-spacing:-0.6px">Settings</h1>
    <div data-name="Tabs" style="display:flex;gap:24px;margin-top:20px;border-bottom:1px solid ${W.border}">
      ${["Profile", "Account", "Notifications", "Billing", "Team"].map((t, i) => `<div style="padding:10px 0;font-size:14px;${i === 0 ? `font-weight:600;color:${W.ink};border-bottom:2px solid ${W.primary};margin-bottom:-1px` : `font-weight:500;color:${W.muted}`}"><span>${t}</span></div>`).join("")}
    </div>
    <section style="display:flex;flex-direction:column;padding-top:24px">
      <div style="display:flex;align-items:center;gap:20px;padding-bottom:24px">${avatar("MS", 64)}<div style="display:flex;gap:10px"><button style="display:flex;align-items:center;justify-content:center;height:36px;padding:0 14px;border-radius:10px;border:1px solid ${W.border};font-size:14px;font-weight:600">Upload photo</button><button style="display:flex;align-items:center;justify-content:center;height:36px;padding:0 14px;border-radius:10px;font-size:14px;font-weight:600;color:${W.muted}">Remove</button></div></div>
      ${setField("Full name", "Maya Singh")}
      ${setField("Email", "maya@northwind.io", "Used to sign in and for receipts.")}
      ${setField("Username", "maya", "northwind.io/maya")}
      ${toggleRow("Weekly digest", "A summary of your team's progress every Monday.", true)}
      ${toggleRow("Product updates", "News about features and improvements.", false)}
    </section>
    <div style="display:flex;justify-content:flex-end;gap:12px;padding-top:24px;border-top:1px solid ${W.line}">
      <button style="display:flex;align-items:center;justify-content:center;height:40px;padding:0 16px;border-radius:10px;border:1px solid ${W.border};font-size:14px;font-weight:600">Cancel</button>
      <button data-role="button" style="display:flex;align-items:center;justify-content:center;height:40px;padding:0 16px;border-radius:10px;background:${W.primary};color:#ffffff;font-size:14px;font-weight:600">Save changes</button>
    </div>
  </main>`,
  true,
);

const signIn = root(
  "Sign in",
  1280,
  832,
  "#ffffff",
  `<main style="flex:1;display:flex;flex-direction:column;justify-content:center;padding:0 112px">
    <div style="display:flex;flex-direction:column;gap:32px;width:380px">
      <div style="display:flex;align-items:center;gap:10px"><div style="width:32px;height:32px;border-radius:9px;background:linear-gradient(135deg, #6366f1, #4338ca);display:flex;align-items:center;justify-content:center">${ic("zap", 18, "#ffffff", 2.4)}</div><span style="font-size:19px;font-weight:700;letter-spacing:-0.4px">Northwind</span></div>
      <div style="display:flex;flex-direction:column;gap:8px"><h1 style="font-size:30px;font-weight:700;letter-spacing:-0.8px">Sign in to your account</h1><p style="font-size:15px;color:${W.muted}">Welcome back. Enter your details to continue.</p></div>
      <button style="display:flex;align-items:center;justify-content:center;gap:10px;height:44px;border-radius:10px;border:1px solid ${W.border};font-size:15px;font-weight:600;color:${W.ink}">${ic("globe", 18, W.ink, 2)}<span>Continue with Google</span></button>
      <div style="display:flex;align-items:center;gap:12px"><div style="flex:1;height:1px;background:${W.border}"></div><span style="font-size:13px;color:${W.faint}">or</span><div style="flex:1;height:1px;background:${W.border}"></div></div>
      <form data-role="form" style="display:flex;flex-direction:column;gap:16px">
        <label style="display:flex;flex-direction:column;gap:6px"><span style="font-size:13px;font-weight:500;color:${W.text}">Email</span><input type="email" placeholder="you@company.com" style="height:44px;padding:0 14px;border-radius:10px;border:1px solid ${W.border};font-size:15px"></label>
        <label style="display:flex;flex-direction:column;gap:6px"><div style="display:flex;justify-content:space-between"><span style="font-size:13px;font-weight:500;color:${W.text}">Password</span><a style="font-size:13px;font-weight:600;color:${W.primary}">Forgot?</a></div><input type="password" placeholder="••••••••" style="height:44px;padding:0 14px;border-radius:10px;border:1px solid ${W.border};font-size:15px"></label>
        <button data-role="button" style="display:flex;align-items:center;justify-content:center;height:44px;margin-top:8px;border-radius:10px;background:${W.primary};color:#ffffff;font-size:15px;font-weight:600">Sign in</button>
      </form>
      <p style="font-size:14px;color:${W.muted}">No account? <a style="font-weight:600;color:${W.primary}">Start a free trial</a></p>
    </div>
  </main>
  <aside data-name="Showcase" style="width:600px;margin:16px;border-radius:24px;background:linear-gradient(160deg, #312e81 0%, #4f46e5 55%, #8b5cf6 100%);display:flex;flex-direction:column;justify-content:space-between;gap:24px;padding:48px;overflow:hidden">
    <div data-name="Preview card" style="align-self:flex-end;width:340px;display:flex;flex-direction:column;gap:16px;padding:20px;border-radius:18px;background:#ffffff;box-shadow:0 24px 48px -12px rgba(15,23,42,0.45)">
      <div style="display:flex;justify-content:space-between;align-items:center"><p style="font-size:14px;font-weight:600;color:${W.ink}">Sprint 24</p><span style="display:flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;background:${W.successSoft};color:#15803d;font-size:12px;font-weight:600">On track</span></div>
      <div style="display:flex;align-items:flex-end;gap:8px;height:84px">${[0.35, 0.5, 0.42, 0.66, 0.58, 0.8, 0.72, 0.95].map((h, i) => `<div style="flex:1;height:${Math.round(h * 84)}px;border-radius:5px;background:${i === 7 ? W.primary : "#e0e7ff"}"></div>`).join("")}</div>
      <div style="display:flex;align-items:center;justify-content:space-between"><div style="display:flex">${avatar("AL", 26, "#fde68a", "#fbbf24", "#78350f")}<div style="margin-left:-8px">${avatar("JK", 26, "#bbf7d0", "#4ade80", "#14532d")}</div><div style="margin-left:-8px">${avatar("RM", 26, "#fbcfe8", "#f472b6", "#831843")}</div></div><p style="font-size:13px;color:${W.muted}">18 of 24 tasks done</p></div>
    </div>
    <div style="display:flex;flex-direction:column;gap:12px;padding:24px;border-radius:18px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.18)">
      <div style="display:flex;gap:2px">${ic("star", 18, "#fde68a", 2)}${ic("star", 18, "#fde68a", 2)}${ic("star", 18, "#fde68a", 2)}${ic("star", 18, "#fde68a", 2)}${ic("star", 18, "#fde68a", 2)}</div>
      <p style="font-size:20px;font-weight:500;line-height:1.5;color:#ffffff">“Northwind replaced four tools for us. Planning meetings went from an hour to fifteen minutes.”</p>
      <div style="display:flex;align-items:center;gap:12px">${avatar("JO", 40, "#fde68a", "#f59e0b", "#78350f")}<div style="display:flex;flex-direction:column"><p style="font-size:15px;font-weight:600;color:#ffffff">Jordan Okafor</p><p style="font-size:13px;color:#c7d2fe">VP Engineering, Orbital</p></div></div>
    </div>
  </aside>`,
  true,
);

const T = (id: string, name: string, html: string, height = 832, device: string | null = "desktop"): TemplateItem => ({ id, name, group: "web", platform: "web", device: height === 832 ? device : null, width: 1280, height, html });

export const WEB_TEMPLATES: TemplateItem[] = [
  T("w-landing", "Landing page", landing, 2296),
  T("w-pricing", "Pricing", pricing, 1216),
  T("w-dashboard", "Dashboard", dashboard),
  T("w-settings", "Settings", settings),
  T("w-sign-in", "Sign in", signIn),
];
