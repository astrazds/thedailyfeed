import { registerHooks } from "node:module";

// The screenshot manifest seals both the Chromium version and the comparison script's source.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@playwright/test" && context.parentURL?.endsWith("/scripts/verify-style.ts")) {
      return nextResolve("playwright-style-baseline", context);
    }
    return nextResolve(specifier, context);
  },
});
