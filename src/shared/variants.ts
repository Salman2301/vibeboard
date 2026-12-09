// Role variants (docs/plans/screen-flows-and-store.md, decisions 8-10): a screen is captured once per device
// and, on the primary device, once per role ticked for it. A variant is stored under one key in shots.device
// (and comments.device): `<device>` for the flow's own role, `<device>@<role>` for another role. So every
// per-device history (versions, current shot, candidates, staleness, comments) is per role too, and a key
// without "@" means exactly what it meant before roles.
//   ""            the primary device, the flow's own (base) role
//   "tablet"      tablet, base role
//   "@member"     the primary device, signed in as member
//   "tablet@member"  only when member is the screen's primary role (other devices run the primary role)

/** Separates the device from the role in a variant key. Device and role ids never contain it. */
export const ROLE_SEP = "@";

/** The variant key of a device (""=primary) and a role (null or the base role = no suffix). */
export function variantKey(device: string, role: string | null, baseRole: string | null = null): string {
  if (!role || role === baseRole) return device;
  return `${device}${ROLE_SEP}${role}`;
}

/** The device and role of a variant key; role null = the flow's own (base) role. */
export function parseVariant(key: string): { device: string; role: string | null } {
  const at = key.indexOf(ROLE_SEP);
  if (at < 0) return { device: key, role: null };
  return { device: key.slice(0, at), role: key.slice(at + 1) || null };
}

/** True for a key of another role than the base one. */
export function isRoleVariant(key: string): boolean {
  return key.includes(ROLE_SEP);
}

/** The device part of a variant key: what device geometry and capture settings are looked up by. */
export function deviceOf(key: string): string {
  return parseVariant(key).device;
}
