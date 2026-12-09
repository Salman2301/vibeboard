// @mentions in comments and replies: `@screen-id`, `@screen-id v2`, `@task#3`, and a screen on one
// device: `@screen-id@mobile`, `@screen-id@mobile v2` (each device has its own versions), or one role variant
// of it: `@screen-id@mobile@member`, `@screen-id@@member` (the app's first device as member; shared/variants.ts).
// Only mentions of things that exist count; anything else stays plain text.

export type Mention =
  /**
   * device: as written ("desktop", "mobile", a role variant "mobile@member" or "@member"), null for the screen as such
   * (its versions are the app's first device's).
   */
  | { kind: "screen"; raw: string; index: number; screenId: string; device: string | null; version: number | null }
  | { kind: "task"; raw: string; index: number; number: number };

export interface MentionLookup {
  /**
   * The screen for an id or one of its aliases, with its version count (the app's first device's) and, for apps with
   * devices, the version count of each device by name; null if unknown.
   */
  screen(id: string): { id: string; versions: number; devices?: Record<string, number> } | null;
  /** The task with this number in the project, if any. */
  task(number: number): { id: string } | null;
}

/** `@t3` addressed T3 itself on the old flow board; it is never a screen. */
const RESERVED = new Set(["t3"]);

// The lead-in keeps e-mail addresses, paths and `@@x` from matching. Screen ids may hold
// dots between characters, but a trailing dot is the end of the sentence. A device id follows
// the screen id after a second @ (device ids have no dots), and a role id after a third (the device may be empty).
const MENTION = /(^|[^\w@/.-])@(?:task#(\d+)|([a-z0-9](?:[a-z0-9_-]|\.(?=[a-z0-9]))*)(?:@((?:[a-z][a-z0-9-]*)?@[a-z][a-z0-9-]*|[a-z][a-z0-9-]*))?(\s+v(\d+)\b)?)/gi;

/** Every syntactic mention, unvalidated. Screen ids are returned as written. */
export function parseMentions(text: string): Mention[] {
  const mentions: Mention[] = [];
  for (const match of text.matchAll(MENTION)) {
    const index = (match.index ?? 0) + match[1].length;
    if (match[2] !== undefined) {
      mentions.push({ kind: "task", raw: `@task#${match[2]}`, index, number: Number(match[2]) });
      continue;
    }
    const screenId = match[3];
    const device = match[4] !== undefined ? match[4].toLowerCase() : null;
    const version = match[6] !== undefined ? Number(match[6]) : null;
    mentions.push({ kind: "screen", raw: match[0].slice(match[1].length), index, screenId, device, version });
  }
  return mentions;
}

/**
 * The mentions that point at something real: screen ids resolved through aliases to the
 * current id, devices kept only when the screen's app has them and versions only when the
 * screen has them on that device (`@home v9` on a screen with two versions is `@home`
 * followed by the text " v9"; `@home@watch v2` is `@home` followed by "@watch v2"). A role
 * variant the screen was never captured as falls back to its device, without the version.
 */
export function resolveMentions(text: string, lookup: MentionLookup): Mention[] {
  const resolved: Mention[] = [];
  for (const mention of parseMentions(text)) {
    if (mention.kind === "task") {
      if (lookup.task(mention.number)) resolved.push(mention);
      continue;
    }
    if (RESERVED.has(mention.screenId.toLowerCase())) continue;
    const screen = lookup.screen(mention.screenId);
    if (!screen) continue;
    const known = (key: string | null): key is string => key !== null && key !== "" && !!screen.devices && key in screen.devices;
    const devicePart = mention.device !== null && mention.device.includes("@") ? mention.device.slice(0, mention.device.indexOf("@")) : null;
    const device = known(mention.device) ? mention.device : known(devicePart) ? devicePart : null;
    const versions = device !== null ? (screen.devices?.[device] ?? 0) : screen.versions;
    const versionOk = device === mention.device && mention.version !== null && mention.version >= 1 && mention.version <= versions;
    const written = `@${mention.screenId}${device !== null ? `@${device}` : ""}`;
    resolved.push({
      kind: "screen",
      raw: versionOk ? mention.raw : device !== null ? mention.raw.slice(0, written.length) : `@${mention.screenId}`,
      index: mention.index,
      screenId: screen.id,
      device,
      version: versionOk ? mention.version : null,
    });
  }
  return resolved;
}
