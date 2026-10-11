// Resolves the @earendil-works/* bare specifiers used by the extensions to
// the installed pi package, so tests can run without a local npm install.
// Override the location with PI_TEST_ROOT if pi lives elsewhere (defaults to
// the global npm install inside the pi-sandbox container).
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
