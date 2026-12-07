// AIR-808: the explicit OFFLINE TEST MODE of the search-index maintenance gate (src/film-search-index-writer.js). Importing this module first opens the gate for the current test
// process only, so the executable tests of the active path can run. It is a test file: nothing in `src` or the Worker imports it or sets the slot, and
// tests/film-search-index-dark-gate.mjs asserts that. There is no runtime flag, route, environment variable or public override.
globalThis[Symbol.for('iptv.film-search-index.offline-test-mode')] = true;
