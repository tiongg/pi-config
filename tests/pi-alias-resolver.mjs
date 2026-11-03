// Points the @earendil-works/* specifiers at the installed pi package.
// PI_TEST_ROOT overrides the location (default: the sandbox image's global install).
import { pathToFileURL } from "node:url";

const PI_ROOT =
  process.env.PI_TEST_ROOT ??
  "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent";

const MAP = {
  "@earendil-works/pi-coding-agent": `${PI_ROOT}/dist/index.js`,
  "@earendil-works/pi-tui": `${PI_ROOT}/node_modules/@earendil-works/pi-tui/dist/index.js`,
};

export function resolve(specifier, context, next) {
  const target = MAP[specifier];
  if (target) return { url: pathToFileURL(target).href, shortCircuit: true };
  return next(specifier, context);
}
