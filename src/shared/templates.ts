// App templates for Add project: real open-source full-stack apps that vibeboard was tested on end to end (added,
// read, explored, local services, seed, sign-ins), and the parsing of a repository the owner pastes instead. Shared
// by the daemon (clone) and the web app (the gallery and the paste field): no Node imports.

export type TemplateDatabase = "postgres" | "sqlite" | "mongodb" | "none";

export interface AppTemplate {
  /** Stable id, also the default folder name of the clone. */
  id: string;
  title: string;
  /** The git URL to clone. */
  repo: string;
  /** The stack in a few words, for the card. */
  stack: string;
  /** What the app is, in one short sentence. */
  blurb: string;
  database: TemplateDatabase;
  /** What to expect while setting it up, when it is more than the five Get started steps. */
  note?: string;
}

/** The tested templates, simplest first. */
export const APP_TEMPLATES: AppTemplate[] = [
  {
    id: "indie-stack",
    title: "Remix Indie Stack",
    repo: "https://github.com/remix-run/indie-stack.git",
    stack: "Remix · Prisma · SQLite",
    blurb: "Notes app with email sign-up and sign-in.",
    database: "sqlite",
  },
  {
    id: "blues-stack",
    title: "Remix Blues Stack",
    repo: "https://github.com/remix-run/blues-stack.git",
    stack: "Remix · Prisma · Postgres",
    blurb: "Notes app with email sign-in, on Postgres.",
    database: "postgres",
  },
  {
    id: "epic-stack",
    title: "Epic Stack",
    repo: "https://github.com/epicweb-dev/epic-stack.git",
    stack: "React Router 7 · Prisma · SQLite",
    blurb: "Full app starter: users, notes, roles, passkeys and email.",
    database: "sqlite",
  },
  {
    id: "saas-starter",
    title: "Next.js SaaS Starter",
    repo: "https://github.com/nextjs/saas-starter.git",
    stack: "Next.js · Drizzle · Postgres · Stripe",
    blurb: "Teams, members, activity log and Stripe billing.",
    database: "postgres",
    note: "Needs Stripe keys: Set up with AI adds a Stripe mock for local runs.",
  },
  {
    id: "nextjs-postgres-auth-starter",
    title: "Next.js Postgres Auth",
    repo: "https://github.com/vercel/nextjs-postgres-auth-starter.git",
    stack: "Next.js · NextAuth · Drizzle · Postgres",
    blurb: "Email and password sign-in with a protected page.",
    database: "postgres",
  },
  {
    id: "umami",
    title: "Umami",
    repo: "https://github.com/umami-software/umami.git",
    stack: "Next.js · Prisma · Postgres",
    blurb: "Privacy-friendly web analytics with a dashboard.",
    database: "postgres",
  },
  {
    id: "pern-store",
    title: "PERN Store",
    repo: "https://github.com/dhatGuy/PERN-Store.git",
    stack: "Express · React · Postgres",
    blurb: "Shop with cart, orders and accounts; API and client in one repo.",
    database: "postgres",
  },
  {
    id: "proshop-v2",
    title: "ProShop",
    repo: "https://github.com/bradtraversy/proshop-v2.git",
    stack: "Express · React · MongoDB",
    blurb: "Shop with cart, checkout and an admin area.",
    database: "mongodb",
    note: "Needs Node 24 or older: its jsonwebtoken uses SlowBuffer, which Node 25 removed. Port 5000 clashes with AirPlay on macOS.",
  },
  {
    id: "hackathon-starter",
    title: "Hackathon Starter",
    repo: "https://github.com/sahat/hackathon-starter.git",
    stack: "Express · Pug · MongoDB",
    blurb: "Server-rendered starter with accounts and profile pages.",
    database: "mongodb",
  },
  {
    id: "svelteforge-admin",
    title: "SvelteForge Admin",
    repo: "https://github.com/ColorlibHQ/svelteforge-admin.git",
    stack: "SvelteKit · Drizzle · SQLite",
    blurb: "Admin dashboard with users, roles and settings.",
    database: "sqlite",
  },
  {
    id: "lithium",
    title: "Lithium",
    repo: "https://github.com/wsvincent/lithium.git",
    stack: "Django · allauth · SQLite",
    blurb: "Django starter with sign-up, sign-in and a few pages.",
    database: "sqlite",
    note: "A Python app: it needs Python 3.12 or newer on this machine.",
  },
];

export interface RepoRef {
  /** What `git clone` gets. */
  url: string;
  /** A folder name for the clone: the repository's name. */
  name: string;
}

const NAME = /^[A-Za-z0-9._-]+$/;

/**
 * The repository behind what the owner pasted: `owner/repo` (GitHub), a GitHub page URL (also one of its
 * /tree/... pages), an https git URL or an scp-style `git@host:owner/repo.git`. null when it is none of these.
 */
export function parseRepoRef(input: string): RepoRef | null {
  const text = input.trim().replace(/^git clone\s+/, "").split(/\s+/)[0] ?? "";
  if (!text || text.startsWith("-")) return null;
  const clean = (name: string) => name.replace(/\.git$/, "");
  // owner/repo
  const short = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(text);
  if (short) return { url: `https://github.com/${short[1]}/${clean(short[2])}.git`, name: clean(short[2]) };
  // git@host:owner/repo(.git)
  const scp = /^[\w.-]+@[\w.-]+:([\w./-]+)$/.exec(text);
  if (scp) {
    const name = clean(scp[1].split("/").filter(Boolean).pop() ?? "");
    return NAME.test(name) ? { url: text, name } : null;
  }
  let url: URL;
  try {
    url = new URL(/^[\w.-]+\.[a-z]{2,}\//i.test(text) ? `https://${text}` : text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:" && url.protocol !== "ssh:") return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (url.hostname === "github.com" || url.hostname === "www.github.com") {
    if (parts.length < 2) return null;
    const name = clean(parts[1]);
    if (!NAME.test(parts[0]) || !NAME.test(name)) return null;
    return { url: `https://github.com/${parts[0]}/${name}.git`, name };
  }
  const name = clean(parts[parts.length - 1] ?? "");
  if (!name || !NAME.test(name)) return null;
  url.hash = "";
  url.search = "";
  return { url: url.toString(), name };
}
