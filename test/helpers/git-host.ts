// A stand-in for GitHub, for tests that clone: git reaches bare repos in a temp folder at https://github.com/… and
// git@github.com:…, without a network. Real git does the cloning; only where the URLs lead is made up.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createTempRepo } from "./ctx.ts";
import { gitIn } from "./git.ts";

export interface GitHost {
  /** Makes `owner/name` with one commit of `files`; null for a repository nobody has pushed to yet. Returns the bare repo's path. */
  repo(path: string, files?: Record<string, string> | null): string;
  /** Resolves once a clone of a `slow/…` repository has reached the server. */
  reached: Promise<void>;
  cleanup(): void;
}

/**
 * Whose repository it is decides what git may do with it over https: `mine/…` can be read and pushed to, `private/…`
 * is refused like one git has no access to, `slow/…` never answers, `offline/…` cannot be reached, and anybody else's
 * can only be read. Over SSH every repository can be read and pushed to. For this process's git, until cleanup().
 */
export async function fakeGitHub(opts: { mine?: string[] } = {}): Promise<GitHost> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibeboard-git-host-")));
  let arrived = () => {};
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/slow/")) return arrived();
    res.writeHead(404).end("Not Found\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const http = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // git applies the longest base that matches.
  const rules = [
    ["insteadOf", "", `file://${root}/`],
    ["pushInsteadOf", "", "file:///nowhere/"],
    ["insteadOf", "private/", `${http}/private/`],
    ["insteadOf", "slow/", `${http}/slow/`],
    ["insteadOf", "offline/", "http://127.0.0.1:1/"],
    ...["mine", ...(opts.mine ?? [])].map((owner) => ["pushInsteadOf", `${owner}/`, `file://${root}/${owner}/`]),
  ];
  const config = join(root, "gitconfig");
  writeFileSync(config, rules.map(([key, path, base]) => `[url "${base}"]\n\t${key} = https://github.com/${path}\n`).join(""));
  // git gives its SSH command the host, then the command to run there.
  const ssh = join(root, "ssh");
  writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\ncd "${root}" && eval "git \${last#git-}"\n`);
  chmodSync(ssh, 0o755);

  const before = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND };
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: config, GIT_SSH_COMMAND: ssh });
  return {
    repo(path, files = { "README.md": "# app\n" }) {
      const bare = join(root, `${path}.git`);
      mkdirSync(dirname(bare), { recursive: true });
      if (!files) gitIn(root, "init", "-q", "--bare", "-b", "main", bare);
      else {
        const source = createTempRepo(files);
        gitIn(root, "clone", "-q", "--bare", source.root, bare);
        source.cleanup();
      }
      return bare;
    },
    reached,
    cleanup() {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
