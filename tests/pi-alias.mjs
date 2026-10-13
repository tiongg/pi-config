// Register the @earendil-works/* alias hook for `node --test`, mirroring the
// aliases pi's own extension loader applies (see pi's
// dist/core/extensions/loader.js). Usage:
//   node --import ./tests/pi-alias.mjs --test 'tests/*.test.ts'
import { register } from "node:module";

register(new URL("./pi-alias-resolver.mjs", import.meta.url));
