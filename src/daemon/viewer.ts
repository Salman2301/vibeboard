// Who is asking. The owner is whoever talks to the daemon directly over loopback; anything that
// came through a tunnel is a guest unless it carries the MCP bearer token or an owner session.
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Viewer } from "../shared/types.ts";
import { OWNER_COOKIE, SESSION_TTL_MS, type OwnerSessions } from "../platform/owner.ts";
import { clearCookie, parseCookies, setCookie } from "./cookies.ts";

export const GUEST_COOKIE = "vibeboard_guest";

export const OWNER_VIEWER: Viewer = Object.freeze({ role: "owner", name: "Owner", guestId: null, projectIds: "all", canComment: true }) as Viewer;

/** Someone with no valid link: may only reach public routes. */
export const ANONYMOUS_VIEWER: Viewer = Object.freeze({ role: "guest", name: "Guest", guestId: null, projectIds: [], canComment: false }) as Viewer;

export function isAnonymous(viewer: Viewer): boolean {
  return viewer.role === "guest" && viewer.guestId === null;
}

export function normalizeAddress(address: string | undefined): string {
  if (!address) return "unknown";
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  const addr = normalizeAddress(address);
  return addr === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr);
}

/** localhost, *.localhost, 127.x.x.x or [::1], with or without a port. */
export function isLocalHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  const hostname = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.replace(/:\d+$/, "");
  const name = hostname.toLowerCase();
  return name === "localhost" || name.endsWith(".localhost") || name === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name);
}

const FORWARD_HEADER = /^(forwarded|via|x-forwarded-.*|x-real-ip|x-client-ip|true-client-ip|x-original-forwarded-for|x-proxy|cf-.*|tailscale-.*|x-zrok-.*|zrok-.*)$/;

/** Headers a reverse proxy or tunnel adds (zrok, cloudflared, tailscale, nginx...). */
export function hasForwardHeaders(req: IncomingMessage): boolean {
  return Object.keys(req.headers).some((name) => FORWARD_HEADER.test(name));
}

/** A request straight from this machine, not relayed by a tunnel. */
export function isDirectLocal(req: IncomingMessage): boolean {
  return isLoopbackAddress(req.socket.remoteAddress) && !hasForwardHeaders(req) && isLocalHostHeader(req.headers.host);
}

export function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface ViewerDeps {
  sessions: OwnerSessions;
  /** The MCP / CLI bearer token: grants owner from anywhere. */
  mcpToken: string;
  /** share.viewerForToken; null while the share module is not up. */
  guestViewer(token: string): Viewer | null;
}

export function resolveViewer(req: IncomingMessage, res: ServerResponse | null, deps: ViewerDeps): Viewer {
  const bearer = bearerToken(req);
  if (bearer && safeEqual(bearer, deps.mcpToken)) return OWNER_VIEWER;
  if (isDirectLocal(req)) return OWNER_VIEWER;

  const cookies = parseCookies(req.headers.cookie);
  const ownerToken = cookies[OWNER_COOKIE];
  if (ownerToken) {
    const session = deps.sessions.verify(ownerToken);
    if (session.valid) {
      if (session.refreshed && res) setCookie(req, res, OWNER_COOKIE, ownerToken, SESSION_TTL_MS / 1000);
      return OWNER_VIEWER;
    }
    if (res) clearCookie(req, res, OWNER_COOKIE);
  }

  const guestToken = cookies[GUEST_COOKIE];
  if (guestToken) {
    const viewer = deps.guestViewer(guestToken);
    if (viewer) return viewer;
    if (res) clearCookie(req, res, GUEST_COOKIE);
  }
  return ANONYMOUS_VIEWER;
}
