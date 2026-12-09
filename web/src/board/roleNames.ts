// How a role id reads on the board. Its own module, free of React and @xyflow types, because the pure board
// modules that name roles (variants.ts) are also typechecked and run under node --test (test/unit/web/).

/** The role id of signed-out lanes and frontier items. */
export const PUBLIC_ROLE = "public";

/** "member" → "Member", "org-admin" → "Org admin". */
export function roleTitle(id: string): string {
  if (id === PUBLIC_ROLE) return "Public";
  const words = id.split(/[-_\s]+/).filter(Boolean).join(" ");
  return words ? words[0].toUpperCase() + words.slice(1) : id;
}
