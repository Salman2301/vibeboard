// Preloaded (node --import) into Playwright when a checkout has no Playwright of its own, so
// the repo's specs can import @playwright/test from vibeboard's copy: a Playwright package the repo
// cannot resolve is resolved from vibeboard's node_modules, so the runner and the specs share one copy.
// NODE_PATH covers the same for CommonJS on Node versions without module.registerHooks.
import * as mod from "node:module";

const BRIDGED = /^(@playwright\/test|playwright|playwright-core)(\/.*)?$/;
const NOT_FOUND = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"]);

function resolve(specifier, context, next) {
  try {
    return next(specifier, context);
  } catch (err) {
    if (!NOT_FOUND.has(err?.code) || !BRIDGED.test(specifier)) throw err;
    return next(specifier, { ...context, parentURL: import.meta.url });
  }
}

if (typeof mod.registerHooks === "function") mod.registerHooks({ resolve });
else mod.register("./pw-bridge-hooks.mjs", import.meta.url);
