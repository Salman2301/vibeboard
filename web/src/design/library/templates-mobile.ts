// Mobile screen templates (iPhone 16 Pro, 402×874): sign in, sign up, onboarding, home feed, profile, settings,
// checkout, chat, dashboard and an empty state. Each is one frame: a flex column root with the status bar, the
// content and the home indicator or tab bar, using fluid widths so the screen also fits other phones.
import type { TemplateItem } from "./index";
import { I, W, avatar, homeIndicator, ic, iosStatusBar, iosTabBar, picture } from "./parts";

const F = `font-family:${I.font}`;
const P = W.primary;

const root = (bg: string, inner: string, name: string) =>
  `<div data-name="${name}" style="${F};position:relative;display:flex;flex-direction:column;width:402px;height:874px;background:${bg};overflow:hidden;color:${I.label}">${inner}</div>`;

const field = (label: string, placeholder: string, type = "text", icon = "") => `<label data-name="${label}" style="display:flex;flex-direction:column;gap:8px">
  <span style="font-size:14px;font-weight:500;color:#3c3c43">${label}</span>
  <div style="display:flex;align-items:center;gap:10px;height:52px;padding:0 16px;border-radius:14px;background:#f4f4f6;border:1px solid #ececf0">${icon ? ic(icon, 18, I.gray, 2) : ""}<input type="${type}" placeholder="${placeholder}" style="flex:1;height:50px;font-size:16px;color:${I.label}"></div>
</label>`;

const primaryButton = (label: string, link?: string) =>
  `<button data-role="button"${link ? ` data-link-to="${link}"` : ""} style="display:flex;align-items:center;justify-content:center;height:54px;border-radius:16px;background:${P};color:#ffffff;font-size:17px;font-weight:600;letter-spacing:-0.3px;box-shadow:0 8px 20px -8px rgba(79,70,229,0.6)">${label}</button>`;

const socialButton = (icon: string, label: string) =>
  `<button style="flex:1;display:flex;align-items:center;justify-content:center;gap:8px;height:52px;border-radius:14px;background:#ffffff;border:1px solid #e5e5ea;font-size:15px;font-weight:600;color:${I.label}">${ic(icon, 18, I.label, 2)}<span>${label}</span></button>`;

const logo = (size = 56) =>
  `<div data-name="Logo" style="width:${size}px;height:${size}px;border-radius:${Math.round(size * 0.3)}px;background:linear-gradient(135deg, #818cf8, #4f46e5);display:flex;align-items:center;justify-content:center;box-shadow:0 10px 24px -8px rgba(79,70,229,0.55)">${ic("sparkles", Math.round(size * 0.5), "#ffffff", 2)}</div>`;

const TABS: [string, string][] = [["home", "Home"], ["search", "Explore"], ["bell", "Activity"], ["user", "Profile"]];

// ---------------------------------------------------------------- sign in, sign up, onboarding

const signIn = root(
  "#ffffff",
  `${iosStatusBar()}
  <main style="flex:1;display:flex;flex-direction:column;gap:32px;padding:40px 24px 0">
    <div style="display:flex;flex-direction:column;gap:20px">${logo()}
      <div style="display:flex;flex-direction:column;gap:8px"><h1 style="font-size:30px;font-weight:700;letter-spacing:-0.8px">Welcome back</h1><p style="font-size:16px;line-height:1.45;color:${I.secondary}">Sign in to pick up where you left off.</p></div>
    </div>
    <form data-name="Form" data-role="form" style="display:flex;flex-direction:column;gap:16px">
      ${field("Email", "you@example.com", "email", "mail")}
      ${field("Password", "••••••••", "password", "lock")}
      <a style="align-self:flex-end;font-size:14px;font-weight:600;color:${P}">Forgot password?</a>
    </form>
    ${primaryButton("Sign in")}
    <div style="display:flex;align-items:center;gap:12px"><div style="flex:1;height:1px;background:#e5e5ea"></div><span style="font-size:13px;color:${I.secondary}">or continue with</span><div style="flex:1;height:1px;background:#e5e5ea"></div></div>
    <div style="display:flex;gap:12px">${socialButton("smartphone", "Apple")}${socialButton("globe", "Google")}</div>
  </main>
  <p style="padding:16px 24px;text-align:center;font-size:15px;color:${I.secondary}">New here? <a style="font-weight:600;color:${P}">Create an account</a></p>
  ${homeIndicator()}`,
  "Sign in",
);

const signUp = root(
  "#ffffff",
  `${iosStatusBar()}
  <div style="display:flex;align-items:center;height:44px;padding:0 12px">${ic("chevron-left", 26, I.label, 2.4)}</div>
  <main style="flex:1;display:flex;flex-direction:column;gap:28px;padding:12px 24px 0">
    <div style="display:flex;flex-direction:column;gap:8px"><h1 style="font-size:30px;font-weight:700;letter-spacing:-0.8px">Create your account</h1><p style="font-size:16px;line-height:1.45;color:${I.secondary}">It takes less than a minute. No card needed.</p></div>
    <form data-name="Form" data-role="form" style="display:flex;flex-direction:column;gap:16px">
      ${field("Full name", "Maya Singh", "text", "user")}
      ${field("Email", "you@example.com", "email", "mail")}
      ${field("Password", "At least 8 characters", "password", "lock")}
      <div style="display:flex;gap:6px">${[1, 1, 1, 0].map((on) => `<div style="flex:1;height:4px;border-radius:2px;background:${on ? "#22c55e" : "#e5e5ea"}"></div>`).join("")}</div>
      <p style="font-size:13px;color:${I.secondary}">Strong password</p>
    </form>
    <label style="display:flex;align-items:flex-start;gap:12px">
      <div style="width:22px;height:22px;border-radius:7px;background:${P};display:flex;align-items:center;justify-content:center;flex-shrink:0">${ic("check", 14, "#ffffff", 3)}</div>
      <p style="font-size:14px;line-height:1.45;color:#3c3c43">I agree to the <a style="font-weight:600;color:${P}">Terms</a> and <a style="font-weight:600;color:${P}">Privacy Policy</a>.</p>
    </label>
  </main>
  <div style="display:flex;flex-direction:column;gap:16px;padding:16px 24px 8px">${primaryButton("Create account")}<p style="text-align:center;font-size:15px;color:${I.secondary}">Already have an account? <a style="font-weight:600;color:${P}">Sign in</a></p></div>
  ${homeIndicator()}`,
  "Sign up",
);

const onboarding = root(
  "#ffffff",
  `${iosStatusBar()}
  <div style="display:flex;justify-content:flex-end;padding:4px 24px"><span style="font-size:16px;font-weight:500;color:${I.secondary}">Skip</span></div>
  <main style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:40px;padding:0 32px">
    <div data-name="Illustration" style="position:relative;width:280px;height:280px;display:flex;align-items:center;justify-content:center">
      <div style="position:absolute;left:0;top:0;width:280px;height:280px;border-radius:50%;background:radial-gradient(circle at 50% 40%, #e0e7ff 0%, #f5f3ff 60%, #ffffff 100%)"></div>
      <div style="position:absolute;left:46px;top:62px;width:188px;height:156px;border-radius:28px;background:#ffffff;box-shadow:0 24px 48px -16px rgba(79,70,229,0.35);display:flex;flex-direction:column;gap:12px;padding:20px">
        <div style="display:flex;align-items:center;gap:10px"><div style="width:32px;height:32px;border-radius:10px;background:#eef2ff;display:flex;align-items:center;justify-content:center">${ic("target", 18, P, 2)}</div><div style="flex:1;height:10px;border-radius:5px;background:#e5e7eb"></div></div>
        <div style="height:8px;border-radius:4px;background:#f1f5f9"></div><div style="width:70%;height:8px;border-radius:4px;background:#f1f5f9"></div>
        <div style="display:flex;gap:6px;padding-top:6px"><div style="flex:3;height:28px;border-radius:8px;background:${P}"></div><div style="flex:1;height:28px;border-radius:8px;background:#eef2ff"></div></div>
      </div>
      <div style="position:absolute;right:18px;top:36px;width:52px;height:52px;border-radius:16px;background:#fef3c7;display:flex;align-items:center;justify-content:center;box-shadow:0 12px 24px -10px rgba(217,119,6,0.5)">${ic("star", 24, "#d97706", 2)}</div>
      <div style="position:absolute;left:20px;bottom:40px;width:48px;height:48px;border-radius:50%;background:#dcfce7;display:flex;align-items:center;justify-content:center;box-shadow:0 12px 24px -10px rgba(22,163,74,0.5)">${ic("check", 22, "#16a34a", 2.6)}</div>
    </div>
    <div style="display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center">
      <h1 style="font-size:28px;font-weight:700;letter-spacing:-0.7px;line-height:1.15">Set goals that actually stick</h1>
      <p style="font-size:16px;line-height:1.5;color:${I.secondary}">Small daily steps, gentle reminders and a streak that keeps you coming back.</p>
    </div>
  </main>
  <div style="display:flex;flex-direction:column;align-items:center;gap:28px;padding:24px 24px 8px">
    <div data-name="Page dots" style="display:flex;gap:6px"><div style="width:22px;height:8px;border-radius:4px;background:${P}"></div><div style="width:8px;height:8px;border-radius:4px;background:#d4d4d8"></div><div style="width:8px;height:8px;border-radius:4px;background:#d4d4d8"></div></div>
    <div style="align-self:stretch;display:flex;flex-direction:column">${primaryButton("Get started")}</div>
  </div>
  ${homeIndicator()}`,
  "Onboarding",
);

// ---------------------------------------------------------------- feed, profile, settings

const post = (initials: string, name: string, meta: string, text: string, from: string, to: string, icon: string, likes: string, comments: string) => `<article data-name="Post" style="display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:20px;background:#ffffff;box-shadow:0 1px 2px rgba(0,0,0,0.04)">
  <div style="display:flex;align-items:center;gap:10px">${avatar(initials, 36)}<div style="flex:1;display:flex;flex-direction:column"><p style="font-size:15px;font-weight:600;letter-spacing:-0.2px">${name}</p><p style="font-size:13px;color:${I.secondary}">${meta}</p></div>${ic("more-horizontal", 20, I.gray, 2)}</div>
  <p style="font-size:15px;line-height:1.45;color:#1c1c1e">${text}</p>
  ${picture("100%", "190px", from, to, icon, 14)}
  <div style="display:flex;align-items:center;gap:20px;color:${I.secondary}"><div style="display:flex;align-items:center;gap:6px">${ic("heart", 20, I.pink, 2)}<span style="font-size:14px;font-weight:500">${likes}</span></div><div style="display:flex;align-items:center;gap:6px">${ic("message-circle", 20, I.gray, 2)}<span style="font-size:14px;font-weight:500">${comments}</span></div><div style="flex:1"></div>${ic("bookmark", 20, I.gray, 2)}</div>
</article>`;

const feed = root(
  "#f2f2f7",
  `${iosStatusBar()}
  <header style="display:flex;align-items:center;justify-content:space-between;padding:4px 20px 12px"><h1 style="font-size:30px;font-weight:700;letter-spacing:-0.6px">Today</h1><div style="display:flex;gap:10px"><div style="width:38px;height:38px;border-radius:50%;background:#ffffff;display:flex;align-items:center;justify-content:center">${ic("search", 19, I.label, 2.2)}</div>${avatar("MS", 38)}</div></header>
  <div data-name="Stories" style="display:flex;gap:14px;padding:0 20px 16px">
    ${[["You", "#e5e7eb", "#d1d5db", "plus"], ["Leo", "#fbcfe8", "#f472b6", ""], ["Ana", "#bae6fd", "#38bdf8", ""], ["Kai", "#bbf7d0", "#4ade80", ""], ["Zoe", "#fde68a", "#fbbf24", ""]]
      .map(([n, a, b, i]) => `<div style="display:flex;flex-direction:column;align-items:center;gap:6px"><div style="padding:2px;border-radius:50%;${i ? "" : "background:linear-gradient(135deg, #f59e0b, #ec4899, #8b5cf6)"}"><div style="width:56px;height:56px;border-radius:50%;border:2px solid #f2f2f7;background:linear-gradient(135deg, ${a}, ${b});display:flex;align-items:center;justify-content:center">${i ? ic(i, 22, "#6b7280", 2.2) : ""}</div></div><span style="font-size:12px;font-weight:500;color:#3c3c43">${n}</span></div>`)
      .join("")}
  </div>
  <main data-name="Feed" data-role="list" data-data="posts[] from the people you follow: author, time, text, photo, likes, comments" style="flex:1;display:flex;flex-direction:column;gap:12px;padding:0 16px;overflow:hidden">
    ${post("LR", "Leo Ramos", "2h · Lisbon", "Golden hour at Miradouro da Senhora do Monte. Worth every one of those stairs.", "#fdba74", "#f472b6", "sun", "248", "32")}
    ${post("AK", "Ana Kim", "5h · Seoul", "First try at a sourdough loaf and I'm never buying bread again.", "#a5b4fc", "#67e8f9", "coffee", "96", "14")}
  </main>
  ${iosTabBar(TABS, 0, P)}`,
  "Home feed",
);

const profile = root(
  "#ffffff",
  `<div data-name="Cover" style="position:relative;height:180px;background:linear-gradient(135deg, #818cf8 0%, #c084fc 55%, #f9a8d4 100%);flex-shrink:0">
    ${iosStatusBar("#ffffff")}
    <div style="display:flex;justify-content:space-between;padding:0 16px"><div style="width:36px;height:36px;border-radius:50%;background:rgba(255,255,255,0.25);display:flex;align-items:center;justify-content:center">${ic("chevron-left", 22, "#ffffff", 2.4)}</div><div style="width:36px;height:36px;border-radius:50%;background:rgba(255,255,255,0.25);display:flex;align-items:center;justify-content:center">${ic("more-horizontal", 20, "#ffffff", 2.4)}</div></div>
  </div>
  <section style="position:relative;display:flex;flex-direction:column;align-items:center;gap:6px;margin-top:-52px;padding:0 24px">
    <div style="padding:4px;border-radius:50%;background:#ffffff">${avatar("MS", 96, "#e0e7ff", "#a5b4fc", "#3730a3")}</div>
    <h1 style="font-size:24px;font-weight:700;letter-spacing:-0.5px;padding-top:6px">Maya Singh</h1>
    <p style="font-size:15px;color:${I.secondary}">Product designer · Berlin</p>
    <p style="font-size:15px;line-height:1.45;text-align:center;color:#3c3c43;padding-top:4px">Designing calm software. Coffee, film cameras and long walks.</p>
  </section>
  <div data-name="Stats" style="display:flex;margin:20px 24px 0;padding:16px 0;border-radius:18px;background:#f6f6f8">
    ${[["128", "Posts"], ["12.4k", "Followers"], ["342", "Following"]].map(([v, l], i) => `<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;${i ? "border-left:1px solid #e5e5ea" : ""}"><span style="font-size:20px;font-weight:700;letter-spacing:-0.4px">${v}</span><span style="font-size:13px;color:${I.secondary}">${l}</span></div>`).join("")}
  </div>
  <div style="display:flex;gap:10px;padding:16px 24px">
    <button data-role="button" style="display:flex;align-items:center;justify-content:center;flex:1;height:46px;border-radius:14px;background:${P};color:#ffffff;font-size:16px;font-weight:600">Follow</button>
    <button data-role="button" style="display:flex;align-items:center;justify-content:center;flex:1;height:46px;border-radius:14px;background:#f2f2f7;color:${I.label};font-size:16px;font-weight:600">Message</button>
  </div>
  <div data-name="Gallery" style="flex:1;display:grid;grid-template-columns:1fr 1fr 1fr;gap:3px;padding:0 0 0;overflow:hidden">
    ${[["#fde68a", "#fb923c"], ["#a5f3fc", "#818cf8"], ["#fbcfe8", "#c084fc"], ["#bbf7d0", "#22d3ee"], ["#fecaca", "#f472b6"], ["#ddd6fe", "#a78bfa"]].map(([a, b]) => picture("100%", "130px", a!, b!, "image", 0)).join("")}
  </div>
  ${iosTabBar(TABS, 3, P)}`,
  "Profile",
);

const sRow = (icon: string, bg: string, label: string, value = "", last = false, toggle = false) => `<div data-name="${label}" style="display:flex;align-items:center;gap:12px;min-height:46px;padding-left:16px">
  <div style="width:30px;height:30px;border-radius:8px;background:${bg};display:flex;align-items:center;justify-content:center;flex-shrink:0">${ic(icon, 17, "#ffffff", 2.2)}</div>
  <div style="flex:1;display:flex;align-items:center;gap:6px;min-height:46px;padding-right:16px;${last ? "" : `border-bottom:0.5px solid ${I.separator}`}">
    <span style="flex:1;font-size:17px;letter-spacing:-0.4px">${label}</span>
    ${value ? `<span style="font-size:17px;color:${I.secondary};letter-spacing:-0.4px">${value}</span>` : ""}
    ${toggle ? `<div style="width:51px;height:31px;border-radius:999px;background:${I.green};padding:2px;display:flex;justify-content:flex-end"><div style="width:27px;height:27px;border-radius:50%;background:#ffffff;box-shadow:0 3px 8px rgba(0,0,0,0.15)"></div></div>` : ic("chevron-right", 16, I.tertiary, 2.6)}
  </div>
</div>`;

const settings = root(
  I.grouped,
  `${iosStatusBar()}
  <h1 style="padding:8px 20px 12px;font-size:34px;font-weight:700;letter-spacing:0.3px">Settings</h1>
  <main style="flex:1;display:flex;flex-direction:column;gap:24px;padding:0 16px;overflow:hidden">
    <div data-name="Account" style="display:flex;align-items:center;gap:14px;padding:14px 16px;border-radius:12px;background:#ffffff">${avatar("MS", 58)}<div style="flex:1;display:flex;flex-direction:column;gap:2px"><p style="font-size:20px;font-weight:600;letter-spacing:-0.3px">Maya Singh</p><p style="font-size:14px;color:${I.secondary}">Account, security, subscription</p></div>${ic("chevron-right", 16, I.tertiary, 2.6)}</div>
    <div data-name="Preferences" style="display:flex;flex-direction:column;border-radius:12px;background:#ffffff;overflow:hidden">
      ${sRow("bell", I.red, "Notifications")}
      ${sRow("moon", I.indigo, "Dark mode", "", false, true)}
      ${sRow("globe", I.blue, "Language", "English")}
      ${sRow("lock", I.gray, "Privacy", "", true)}
    </div>
    <div data-name="Data" style="display:flex;flex-direction:column;border-radius:12px;background:#ffffff;overflow:hidden">
      ${sRow("cloud", I.teal, "Backup", "Daily")}
      ${sRow("download", I.green, "Export data")}
      ${sRow("help-circle", I.orange, "Help and feedback", "", true)}
    </div>
    <button data-role="button" style="display:flex;align-items:center;justify-content:center;height:46px;border-radius:12px;background:#ffffff;color:${I.red};font-size:17px;letter-spacing:-0.4px">Sign out</button>
  </main>
  ${iosTabBar([["home", "Home"], ["search", "Explore"], ["bell", "Activity"], ["settings", "Settings"]], 3, P)}`,
  "Settings",
);

// ---------------------------------------------------------------- checkout, chat, dashboard, empty

const lineItem = (name: string, meta: string, price: string, from: string, to: string, icon: string) => `<div data-name="${name}" style="display:flex;align-items:center;gap:14px">
  ${picture("64px", "64px", from, to, icon, 14)}
  <div style="flex:1;display:flex;flex-direction:column;gap:2px"><p style="font-size:16px;font-weight:600;letter-spacing:-0.2px">${name}</p><p style="font-size:14px;color:${I.secondary}">${meta}</p></div>
  <p style="font-size:16px;font-weight:600">${price}</p>
</div>`;

const checkout = root(
  "#ffffff",
  `${iosStatusBar()}
  <header style="display:flex;align-items:center;justify-content:space-between;height:44px;padding:0 16px">${ic("chevron-left", 26, I.label, 2.4)}<h2 style="font-size:17px;font-weight:600;letter-spacing:-0.4px">Checkout</h2><div style="width:26px"></div></header>
  <main style="flex:1;display:flex;flex-direction:column;gap:24px;padding:16px 20px 0;overflow:hidden">
    <section data-name="Items" style="display:flex;flex-direction:column;gap:16px">
      ${lineItem("Ceramic pour-over", "Sand · Qty 1", "$48.00", "#fde68a", "#f59e0b", "coffee")}
      ${lineItem("Linen apron", "Olive · Qty 1", "$36.00", "#bbf7d0", "#10b981", "package")}
    </section>
    <section data-name="Delivery" style="display:flex;flex-direction:column;gap:10px">
      <h3 style="font-size:13px;font-weight:600;letter-spacing:0.4px;text-transform:uppercase;color:${I.secondary}">Deliver to</h3>
      <div style="display:flex;align-items:center;gap:12px;padding:14px 16px;border-radius:16px;border:1px solid #e5e5ea">${ic("map-pin", 20, P, 2)}<div style="flex:1;display:flex;flex-direction:column;gap:2px"><p style="font-size:15px;font-weight:600">Home</p><p style="font-size:14px;color:${I.secondary}">Torstraße 112, 10119 Berlin</p></div>${ic("chevron-right", 16, I.tertiary, 2.6)}</div>
    </section>
    <section data-name="Payment" style="display:flex;flex-direction:column;gap:10px">
      <h3 style="font-size:13px;font-weight:600;letter-spacing:0.4px;text-transform:uppercase;color:${I.secondary}">Pay with</h3>
      <div style="display:flex;align-items:center;gap:12px;padding:14px 16px;border-radius:16px;border:2px solid ${P};background:#f5f5ff"><div style="width:40px;height:28px;border-radius:6px;background:linear-gradient(135deg, #1e1b4b, #4338ca);display:flex;align-items:center;justify-content:center">${ic("credit-card", 16, "#ffffff", 2)}</div><div style="flex:1;display:flex;flex-direction:column;gap:2px"><p style="font-size:15px;font-weight:600">Visa ···· 4242</p><p style="font-size:14px;color:${I.secondary}">Expires 08/28</p></div><div style="width:22px;height:22px;border-radius:50%;background:${P};display:flex;align-items:center;justify-content:center">${ic("check", 13, "#ffffff", 3)}</div></div>
    </section>
    <section data-name="Summary" style="display:flex;flex-direction:column;gap:10px;padding:16px;border-radius:16px;background:#f6f6f8">
      ${[["Subtotal", "$84.00"], ["Shipping", "Free"], ["Tax", "$6.72"]].map(([a, b]) => `<div style="display:flex;justify-content:space-between;font-size:15px"><span style="color:${I.secondary}">${a}</span><span style="font-weight:500">${b}</span></div>`).join("")}
      <div style="height:1px;background:#e5e5ea"></div>
      <div style="display:flex;justify-content:space-between;font-size:17px;font-weight:700"><span>Total</span><span>$90.72</span></div>
    </section>
  </main>
  <div style="display:flex;flex-direction:column;padding:16px 20px 4px">${primaryButton("Pay $90.72")}</div>
  ${homeIndicator()}`,
  "Checkout",
);

const bubble = (text: string, mine: boolean, time = "") => `<div style="display:flex;flex-direction:column;align-items:${mine ? "flex-end" : "flex-start"};gap:4px">
  <p style="max-width:270px;padding:10px 14px;border-radius:20px;${mine ? `border-bottom-right-radius:6px;background:${P};color:#ffffff` : "border-bottom-left-radius:6px;background:#f0f0f3;color:#1c1c1e"};font-size:16px;line-height:1.4">${text}</p>
  ${time ? `<span style="font-size:12px;color:${I.secondary};padding:0 6px">${time}</span>` : ""}
</div>`;

const chat = root(
  "#ffffff",
  `${iosStatusBar()}
  <header data-name="Header" style="display:flex;align-items:center;gap:12px;padding:6px 16px 12px;border-bottom:0.5px solid ${I.separator}">
    ${ic("chevron-left", 26, P, 2.4)}
    <div style="position:relative">${avatar("LR", 40, "#fbcfe8", "#f472b6", "#831843")}<div style="position:absolute;right:0;bottom:0;width:12px;height:12px;border-radius:50%;background:#22c55e;border:2px solid #ffffff"></div></div>
    <div style="flex:1;display:flex;flex-direction:column"><p style="font-size:16px;font-weight:600;letter-spacing:-0.2px">Leo Ramos</p><p style="font-size:13px;color:#16a34a">Online</p></div>
    ${ic("phone", 22, P, 2)}${ic("video", 22, P, 2)}
  </header>
  <main data-name="Messages" data-role="list" data-data="messages[] of the conversation: text, sender, time" style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;gap:10px;padding:16px;overflow:hidden">
    <p style="align-self:center;font-size:12px;font-weight:500;color:${I.secondary};padding-bottom:6px">Today 9:12</p>
    ${bubble("Hey! Are we still on for the climbing gym tonight?", false)}
    ${bubble("Yes! 7pm works for me 🙌", true)}
    ${bubble("Perfect. I'll bring the spare shoes for Ana.", false)}
    ${bubble("Amazing, thank you. Want to grab ramen after?", true, "Read 9:16")}
    <div style="display:flex;gap:4px;padding:12px 14px;border-radius:20px;background:#f0f0f3;align-self:flex-start">${[0.4, 0.6, 0.8].map((o) => `<div style="width:8px;height:8px;border-radius:50%;background:#8e8e93;opacity:${o}"></div>`).join("")}</div>
  </main>
  <div data-name="Composer" style="display:flex;align-items:center;gap:10px;padding:8px 12px">
    <div style="width:36px;height:36px;border-radius:50%;background:#f0f0f3;display:flex;align-items:center;justify-content:center">${ic("plus", 20, I.gray, 2.4)}</div>
    <div style="flex:1;display:flex;align-items:center;height:40px;padding:0 16px;border-radius:20px;border:1px solid #e5e5ea"><span style="flex:1;font-size:16px;color:${I.gray}">Message</span>${ic("smile", 20, I.gray, 2)}</div>
    <div style="width:36px;height:36px;border-radius:50%;background:${P};display:flex;align-items:center;justify-content:center">${ic("arrow-up", 20, "#ffffff", 2.6)}</div>
  </div>
  ${homeIndicator()}`,
  "Chat",
);

const ring = (pct: number, color: string, size = 64) => {
  const r = (size - 8) / 2;
  const c = 2 * Math.PI * r;
  return `<svg data-name="Ring" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" fill="none" style="width:${size}px;height:${size}px"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" stroke="#eef0f4" stroke-width="8"/><circle cx="${size / 2}" cy="${size / 2}" r="${r}" stroke="${color}" stroke-width="8" stroke-linecap="round" stroke-dasharray="${(c * pct).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 ${size / 2} ${size / 2})"/></svg>`;
};

const dashboard = root(
  "#f4f5f9",
  `${iosStatusBar()}
  <header style="display:flex;align-items:center;justify-content:space-between;padding:4px 20px 16px"><div style="display:flex;flex-direction:column;gap:2px"><p style="font-size:15px;color:${I.secondary}">Good morning, Maya</p><h1 style="font-size:28px;font-weight:700;letter-spacing:-0.6px">Your week</h1></div>${avatar("MS", 44)}</header>
  <main style="flex:1;display:flex;flex-direction:column;gap:14px;padding:0 16px;overflow:hidden">
    <section data-name="Balance" style="display:flex;flex-direction:column;gap:18px;padding:20px;border-radius:24px;background:linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%);color:#ffffff;box-shadow:0 16px 32px -14px rgba(79,70,229,0.7)">
      <div style="display:flex;justify-content:space-between;align-items:center"><p style="font-size:14px;font-weight:500;opacity:0.8">Total balance</p>${ic("more-horizontal", 20, "#ffffff", 2.4)}</div>
      <p style="font-size:38px;font-weight:700;letter-spacing:-1.2px;line-height:1">$12,480.20</p>
      <div style="display:flex;gap:10px">
        <div style="flex:1;display:flex;align-items:center;justify-content:center;gap:6px;height:40px;border-radius:12px;background:rgba(255,255,255,0.18)">${ic("arrow-up-right", 18, "#ffffff", 2.2)}<span style="font-size:14px;font-weight:600">Send</span></div>
        <div style="flex:1;display:flex;align-items:center;justify-content:center;gap:6px;height:40px;border-radius:12px;background:rgba(255,255,255,0.18)">${ic("download", 18, "#ffffff", 2.2)}<span style="font-size:14px;font-weight:600">Receive</span></div>
      </div>
    </section>
    <div style="display:flex;gap:14px">
      <section data-name="Goal" style="flex:1;display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:20px;background:#ffffff">${ring(0.72, "#22c55e")}<div style="display:flex;flex-direction:column;gap:2px"><p style="font-size:20px;font-weight:700;letter-spacing:-0.4px">72%</p><p style="font-size:13px;color:${I.secondary}">Savings goal</p></div></section>
      <section data-name="Spending" style="flex:1;display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:20px;background:#ffffff">
        <div style="display:flex;align-items:flex-end;gap:6px;height:64px">${[0.4, 0.7, 0.5, 0.9, 0.6, 0.8, 0.45].map((h, i) => `<div style="flex:1;height:${Math.round(h * 64)}px;border-radius:4px;background:${i === 3 ? P : "#e0e7ff"}"></div>`).join("")}</div>
        <div style="display:flex;flex-direction:column;gap:2px"><p style="font-size:20px;font-weight:700;letter-spacing:-0.4px">$1,284</p><p style="font-size:13px;color:${I.secondary}">Spent this week</p></div>
      </section>
    </div>
    <section data-name="Transactions" data-role="list" data-data="the latest transactions: merchant, category, amount, date" style="display:flex;flex-direction:column;gap:4px;padding:8px 16px;border-radius:20px;background:#ffffff">
      ${[["coffee", "#fef3c7", "#d97706", "Blue Bottle", "Food and drink", "-$6.40"], ["shopping-bag", "#fce7f3", "#db2777", "Uniqlo", "Shopping", "-$89.90"], ["briefcase", "#dcfce7", "#16a34a", "Salary", "Income", "+$4,200.00"]]
        .map(([i, bg, fg, n, c, a]) => `<div style="display:flex;align-items:center;gap:12px;height:56px"><div style="width:40px;height:40px;border-radius:12px;background:${bg};display:flex;align-items:center;justify-content:center">${ic(i!, 20, fg, 2)}</div><div style="flex:1;display:flex;flex-direction:column"><p style="font-size:15px;font-weight:600">${n}</p><p style="font-size:13px;color:${I.secondary}">${c}</p></div><p style="font-size:15px;font-weight:600;color:${a!.startsWith("+") ? "#16a34a" : I.label}">${a}</p></div>`)
        .join("")}
    </section>
  </main>
  ${iosTabBar([["home", "Home"], ["pie-chart", "Insights"], ["credit-card", "Cards"], ["user", "Profile"]], 0, P)}`,
  "Dashboard",
);

const empty = root(
  "#ffffff",
  `${iosStatusBar()}
  <h1 style="padding:8px 20px 0;font-size:34px;font-weight:700;letter-spacing:0.3px">Projects</h1>
  <main style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:24px;padding:0 40px 40px;text-align:center">
    <div data-name="Illustration" style="position:relative;width:160px;height:140px">
      <div style="position:absolute;left:20px;top:28px;width:120px;height:96px;border-radius:20px;background:#eef2ff;transform:rotate(-8deg)"></div>
      <div style="position:absolute;left:20px;top:20px;width:120px;height:96px;border-radius:20px;background:#ffffff;border:1.5px solid #e0e7ff;box-shadow:0 16px 32px -16px rgba(79,70,229,0.45);display:flex;align-items:center;justify-content:center">${ic("folder", 44, P, 1.6)}</div>
      <div style="position:absolute;right:6px;top:0;width:40px;height:40px;border-radius:50%;background:${P};display:flex;align-items:center;justify-content:center;box-shadow:0 8px 16px -6px rgba(79,70,229,0.6)">${ic("plus", 22, "#ffffff", 2.6)}</div>
    </div>
    <div style="display:flex;flex-direction:column;gap:8px"><h2 style="font-size:22px;font-weight:700;letter-spacing:-0.4px">No projects yet</h2><p style="font-size:16px;line-height:1.5;color:${I.secondary}">Create your first project to start collecting ideas, tasks and files in one place.</p></div>
    <button data-role="button" style="display:flex;align-items:center;gap:8px;height:50px;padding:0 24px;border-radius:14px;background:${P};color:#ffffff;font-size:17px;font-weight:600">${ic("plus", 20, "#ffffff", 2.4)}<span>New project</span></button>
    <a style="font-size:15px;font-weight:600;color:${P}">Import from Notion</a>
  </main>
  ${iosTabBar([["folder", "Projects"], ["calendar", "Today"], ["inbox", "Inbox"], ["user", "Profile"]], 0, P)}`,
  "Empty state",
);

const T = (id: string, name: string, html: string): TemplateItem => ({ id, name, group: "mobile", platform: "ios", device: "iphone-16-pro", width: 402, height: 874, html });

export const MOBILE_TEMPLATES: TemplateItem[] = [
  T("m-sign-in", "Sign in", signIn),
  T("m-sign-up", "Sign up", signUp),
  T("m-onboarding", "Onboarding", onboarding),
  T("m-feed", "Home feed", feed),
  T("m-profile", "Profile", profile),
  T("m-settings", "Settings", settings),
  T("m-checkout", "Checkout", checkout),
  T("m-chat", "Chat", chat),
  T("m-dashboard", "Dashboard", dashboard),
  T("m-empty", "Empty state", empty),
];
