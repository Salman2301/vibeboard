// Which notifications pop up as a toast where the owner is: a project's notification only on that project's
// pages (or on pages that belong to no project, like Home and Inbox). Every notification still lands in the Inbox.

/** The project slug of an app path (`/p/<slug>/…`), or null outside a project. */
export function projectSlugOfPath(pathname: string): string | null {
  const m = /^\/p\/([^/?#]+)/.exec(pathname);
  return m ? decodeURIComponent(m[1]) : null;
}

/** True when a notification of `projectSlug` (null: not tied to a project) should toast at `pathname`. */
export function toastsHere(projectSlug: string | null, pathname: string): boolean {
  if (!projectSlug) return true;
  const here = projectSlugOfPath(pathname);
  return here === null || here === projectSlug;
}
