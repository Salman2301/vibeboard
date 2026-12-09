// Resolve hook for pw-bridge.mjs: a Playwright package the repo cannot resolve is resolved
// from vibeboard's own node_modules instead, so the runner and the specs share one copy.
const BRIDGED = /^(@playwright\/test|playwright|playwright-core)(\/.*)?$/;

export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND" || !BRIDGED.test(specifier)) throw err;
    return next(specifier, { ...context, parentURL: import.meta.url });
  }
}
