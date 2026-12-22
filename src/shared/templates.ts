// Where a new project comes from: the repository URL or folder the owner gives Add project (or `vibeboard init`),
// what a clone under way looks like, and the app templates: real open-source full-stack apps that vibeboard was tested
// on end to end (added, read, explored, local services, seed, sign-ins). Shared by the daemon (clone) and the web app
// (the field and the gallery): no Node imports.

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

/** A folder name a clone can have (so never "." or ".."). */
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

/**
 * The repository behind what the owner pasted: `owner/repo` (GitHub), the URL of its page or of one inside it
 * (GitHub, GitLab, Bitbucket, Codeberg), a git URL or an scp-style `git@host:owner/repo.git`, alone or in the command
 * a page offers (`git clone --depth 1 <url>`, `gh repo clone owner/repo`). null when it is none of these.
 */
export function parseRepoRef(input: string): RepoRef | null {
  const words = input.trim().replace(/^(?:git|gh repo) clone\s+/, "").split(/\s+/);
  const text = words.find((word) => /^(?:\w+:\/\/|[\w.-]+@)/.test(word)) ?? words[0] ?? "";
  if (!text || text.startsWith("-")) return null;
  const clean = (name: string) => name.replace(/\.git$/, "");
  // owner/repo
  const short = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(text);
  if (short) return NAME.test(clean(short[2])) ? { url: `https://github.com/${short[1]}/${clean(short[2])}.git`, name: clean(short[2]) } : null;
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
  // A page inside the repository, copied from the address bar: GitLab puts those after /-/, the others after owner/repo.
  const host = url.hostname.replace(/^www\./, "");
  const parts = url.pathname.split("/-/")[0].split("/").filter(Boolean);
  if (url.protocol !== "ssh:" && ["github.com", "bitbucket.org", "codeberg.org"].includes(host)) {
    if (parts.length < 2) return null;
    const name = clean(parts[1]);
    if (!NAME.test(parts[0]) || !NAME.test(name)) return null;
    return { url: `https://${host}/${parts[0]}/${name}.git`, name };
  }
  const name = clean(parts[parts.length - 1] ?? "");
  if (!name || !NAME.test(name)) return null;
  url.hash = "";
  url.search = "";
  url.pathname = parts.join("/");
  return { url: url.toString(), name };
}

/** What Add project's one field holds: a folder on this machine, or a repository to clone. */
export type AddSource = { kind: "folder"; path: string } | ({ kind: "repo" } & RepoRef);

/** Reads that field: a path that starts with / or ~ (quotes around it are dropped), else parseRepoRef. null when it is neither. */
export function readAddSource(input: string): AddSource | null {
  const text = input.trim().replace(/^(["'])(.+)\1$/, "$2");
  if (text.startsWith("/") || text === "~" || text.startsWith("~/")) return { kind: "folder", path: text };
  const ref = parseRepoRef(text);
  return ref ? { kind: "repo", ...ref } : null;
}

/**
 * A repository as people write it, "github.com/acme/shop", whichever form its URL has (https, ssh or git@host:path):
 * without the login, port and .git. Anything that is not a URL (a local path) comes back as it is.
 */
export function repoLabel(url: string): string {
  const m = /^(?:[a-z][a-z+.-]*:\/\/)?(?:[^@/]+@)?([^/:@]+)(?::\d+(?=\/))?[:/](.+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1].toLowerCase()}/${m[2].replace(/^\/+/, "")}` : url.trim();
}

/** Whether two URLs name the same repository, in any of their forms and whatever the case. */
export function sameRepo(a: string, b: string): boolean {
  const norm = (s: string) => repoLabel(s).replace(/\/+$/, "").replace(/\.git$/, "").toLowerCase();
  return norm(a) !== "" && norm(a) === norm(b);
}

/** A clone under way, as the page shows it. */
export interface CloneState {
  /** The folder it becomes once it is whole. */
  root: string;
  /** What is cloned (repoLabel). */
  repo: string;
  stage: "starting" | "downloading" | "unpacking" | "writing";
  /** 0 to 1 over the whole clone; null while git has not said how much there is. */
  progress: number | null;
  /** Bytes downloaded so far; null outside the download. */
  received: number | null;
}

/** What a finished clone is. */
export interface CloneResult {
  /** The clone's folder. */
  root: string;
  url: string;
  /** It was there already: this folder is a clone of the same repository. */
  existed: boolean;
  /** The clone's remote: "origin" when the owner can push to it, "upstream" for someone else's (vibeboard pushes to origin only). */
  remote: string;
}
