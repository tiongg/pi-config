// Mirrors the @earendil-works/* aliases pi's own extension loader applies
// (see pi's dist/core/extensions/loader.js).
import { register } from 'node:module';

register(new URL('./pi-alias-resolver.mjs', import.meta.url));
